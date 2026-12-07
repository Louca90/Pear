import { callRecordText, parseCallRecord } from './callText';
import { File, Paths } from 'expo-file-system';
import { SQLiteDatabase } from 'expo-sqlite';

import { exportPlainCopy, isDatabaseEncrypted, openEncryptedDatabase } from './db/encryption';
import { decryptFileKey, encryptFileKey, isEncryptedFileKey, openStoreKey, sealStoreKey } from './db/fileKeys';
import { hasSearchIndex, LATEST_VERSION, migrate, rebuildSearchIndex, schemaVersion, searchIndexIsStale } from './db/migrations';
import { ftsQuery, likePattern } from './search';
import { parseEphemeralSystem } from './ephemeral';
import { deleteStoredFile, formatSize, storedFileId } from './files';
import { DB_NAME } from '../config';
import { t } from '../i18n';
import { SESSION_BROKEN, SESSION_REPAIRED, UPDATE_REQUIRED } from './protocol';

// Mes messages : sending (pas encore confirmé), delivered (reçu par l'autre), read (lu par l'autre),
// refused (fichier refusé par l'autre : il ne repart plus).
// Messages reçus : offered (fichier trop lourd, il attend notre accord), receiving (fichier en cours),
// delivered (pas lu), read-pending (lu, l'autre n'est pas encore prévenu), read, refused (fichier refusé).
// scheduled : envoi programmé, le message attend sur ce téléphone jusqu'à son heure (scheduled_at).
export type MessageStatus = 'sending' | 'offered' | 'receiving' | 'delivered' | 'read-pending' | 'read' | 'refused' | 'scheduled';
// wallpaper et avatar passent par le transfert de fichiers. avatar n'apparaît jamais dans la conversation.
// location : position en direct (lot 4.8), le texte est la dernière position reçue (src/chat/location.ts).
export type MessageKind = 'text' | 'image' | 'video' | 'audio' | 'file' | 'wallpaper' | 'avatar' | 'system' | 'location';

export type ConversationSettings = {
  my_bubble: string | null;
  their_bubble: string | null;
  wallpaper_uri: string | null;
  // Messages éphémères (lot 4.7) : durée de vie des nouveaux messages en secondes, null si coupé.
  ephemeral: number | null;
};

export type ContactProfile = {
  name: string | null;
  photo_uri: string | null;
  sent_version: string | null;
};

// Pour un fichier, "text" contient son nom.
export type Message = {
  id: string;
  contact: string;
  mine: number;
  text: string;
  status: MessageStatus;
  created_at: number;
  kind: MessageKind;
  file_uri: string | null;
  file_size: number | null;
  file_mime: string | null;
  // Clé aléatoire propre au fichier, transmise dans un message protégé par le ratchet.
  file_key: string | null;
  reply_to: string | null;
  edited: number;
  my_reaction: string | null;
  their_reaction: string | null;
  // Épinglé : l'heure de l'épinglage (0 sinon).
  pinned?: number;
  // Photo ou vidéo prise avec la caméra de Pear.
  from_camera?: number;
  // Transféré depuis une autre conversation.
  forwarded?: number;
  // Session de connexion (regroupement des bulles) ; absente sur les anciens messages.
  conn_session?: number | null;
  // Heure de chaque réaction (absente sur les anciennes).
  my_reaction_at?: number | null;
  their_reaction_at?: number | null;
  // Heure d'envoi programmée (heure de Paris), tant que le message attend.
  scheduled_at?: number | null;
  // Compléments du message en JSON (src/chat/meta.ts) : forme d'onde, miniature floue, aperçu de lien.
  meta?: string | null;
  // Album (lot 4.5) : les médias envoyés ensemble portent le même identifiant.
  album?: string | null;
  // Message éphémère (lot 4.7) : l'heure à laquelle il s'efface de ce téléphone.
  expires_at?: number | null;
  // Média à vue unique : 1 = à voir une fois, 2 = déjà ouvert (le fichier est effacé).
  view_once?: number;
  // Message pas encore distribué : heure du dernier essai réellement parti du téléphone (envoi direct
  // réussi, push accepté par le serveur, dépôt dans le relais), nombre de ces essais.
  last_attempt_at?: number | null;
  attempts?: number;
  // Le texte chiffré une seule fois (enveloppe du ratchet en JSON), renvoyé tel quel à chaque essai.
  sealed_packet?: string | null;
};

export type NewMessage = Pick<Message, 'id' | 'contact' | 'mine' | 'text' | 'status' | 'created_at'> & Partial<Message>;

// Une action à faire connaître à l'autre téléphone : elle reste ici tant qu'il ne l'a pas confirmée.
export type OutboxEvent = {
  id: string;
  payload: string;
  created_at: number;
};

const BACKUP_SUFFIX = '.bak';
// Une demande de pairing expire au bout de 7 jours, comme sur le serveur.
const REQUEST_EXPIRY_MS = 7 * 24 * 3600 * 1000;

let instance: SQLiteDatabase | null = null;

// Rien ne s'exécute au chargement du module : la base est ouverte (et migrée) au premier accès.
// App l'appelle au démarrage pour afficher une erreur claire si la migration échoue.
export function openDatabase(): SQLiteDatabase {
  instance ??= openAndMigrate();
  return instance;
}

// --- Cache de lecture ---
// Les écrans relisent la base à chaque rendu (dernier message, profil, réglages de chaque
// conversation). Tant que rien n'a été écrit, une même requête rend le même résultat : il est gardé
// en mémoire, et tout est oublié à la moindre écriture. Toutes les lectures et écritures de ce fichier
// passent par db() ; un accès direct à la base (migration, sauvegarde) doit appeler forgetReads().
// Chaque appel reçoit ses propres objets : modifier un résultat ne touche pas au cache.
type SqlParams = Parameters<SQLiteDatabase['getAllSync']> extends [string, ...infer Rest] ? Rest : never;
const reads = new Map<string, unknown>();
const READS_MAX = 800;
const NO_ROW = Symbol('aucune ligne');

export function forgetReads() {
  if (reads.size > 0) reads.clear();
}

function remember<T>(kind: string, sql: string, params: unknown[], read: () => T): T {
  const key = kind + sql + ' | ' + JSON.stringify(params);
  if (reads.has(key)) return reads.get(key) as T;
  const value = read();
  // Les requêtes datées (« depuis maintenant ») ne se répètent jamais : le cache ne doit pas grossir sans fin.
  if (reads.size >= READS_MAX) reads.clear();
  reads.set(key, value);
  return value;
}

const cached = {
  getAllSync<T>(sql: string, ...params: unknown[]): T[] {
    const rows = remember('a', sql, params, () => openDatabase().getAllSync<T>(sql, ...(params as SqlParams)));
    return rows.map((row) => ({ ...row }));
  },
  getFirstSync<T>(sql: string, ...params: unknown[]): T | null {
    const row = remember('f', sql, params, () => openDatabase().getFirstSync<T>(sql, ...(params as SqlParams)) ?? NO_ROW);
    return row === NO_ROW ? null : ({ ...(row as T) });
  },
  runSync(sql: string, ...params: unknown[]) {
    forgetReads();
    return openDatabase().runSync(sql, ...(params as SqlParams));
  },
  execSync(sql: string) {
    forgetReads();
    openDatabase().execSync(sql);
  },
  withTransactionSync(task: () => void) {
    forgetReads();
    try {
      openDatabase().withTransactionSync(task);
    } finally {
      // Annulée ou non : ce qui a été lu pendant la transaction n'est plus sûr.
      forgetReads();
    }
  },
};

const db = () => cached;

// Copie cohérente et compacte de la base, sans son journal (sauvegarde, lot 12). Le chemin est un
// chemin de fichier brut, pas une URI.
export function snapshotDatabase(path: string) {
  if (isDatabaseEncrypted()) exportPlainCopy(openDatabase(), path);
  else db().execSync(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
}

// expo-sqlite range ses bases dans files/SQLite. defaultDatabaseDirectory est un chemin brut que File
// refuse (« URI is not absolute ») : on part de Paths.document, qui est une URI file://.
function databaseFile(suffix = '') {
  return new File(Paths.document, 'SQLite', DB_NAME + suffix);
}

// Avant toute migration d'une base existante, on garde une copie, supprimée seulement une fois la
// base migrée vérifiée. En cas d'échec, l'historique reste dans pear.db.bak.
// Anciennes versions : les clés des transferts terminés sont effacées, celles des transferts en cours
// chiffrées. Sans effet une fois fait.
function protectFileKeys(database: SQLiteDatabase) {
  database.runSync(
    "UPDATE messages SET file_key = NULL WHERE file_key IS NOT NULL AND ((mine = 1 AND status IN ('delivered', 'read', 'refused')) OR (mine = 0 AND status NOT IN ('offered', 'receiving')))",
  );
  const plain = database
    .getAllSync<{ id: string; contact: string; file_key: string }>('SELECT id, contact, file_key FROM messages WHERE file_key IS NOT NULL')
    .filter((row) => !isEncryptedFileKey(row.file_key));
  if (plain.length === 0) return;
  database.withTransactionSync(() => {
    for (const row of plain) database.runSync('UPDATE messages SET file_key = ? WHERE id = ? AND contact = ?', encryptFileKey(row.file_key), row.id, row.contact);
  });
}

// Copies d'avant migration : effacées une fois la base à jour (celles d'avant le lot 2.2 étaient en clair).
function deleteMigrationBackups() {
  for (const suffix of ['', '-wal']) {
    const backup = databaseFile(suffix + BACKUP_SUFFIX);
    if (backup.exists) backup.delete();
  }
}

function openAndMigrate() {
  let database = openEncryptedDatabase(DB_NAME);
  const version = schemaVersion(database);
  if (version >= LATEST_VERSION) {
    protectFileKeys(database);
    deleteMigrationBackups();
    checkSearchIndex(database);
    return database;
  }

  const existing = version > 0;
  if (existing) {
    database.closeSync();
    for (const suffix of ['', '-wal']) {
      const file = databaseFile(suffix);
      const backup = databaseFile(suffix + BACKUP_SUFFIX);
      if (backup.exists) backup.delete();
      if (file.exists) file.copySync(backup);
    }
    database = openEncryptedDatabase(DB_NAME);
  }
  migrate(database);

  const integrity = database.getFirstSync<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check;
  if (schemaVersion(database) !== LATEST_VERSION || integrity !== 'ok') {
    throw new Error(`Mise à jour de la base de messages incomplète (version ${schemaVersion(database)}, ${integrity}).`);
  }
  protectFileKeys(database);
  if (existing) deleteMigrationBackups();
  checkSearchIndex(database);
  return database;
}

// --- Recherche (lot 4.1) ---

let searchIndexed = false;

// L'index de recherche existe-t-il, et désigne-t-il toujours les bons messages ? Reconstruit sinon
// (base restaurée d'une sauvegarde, par exemple). Sans FTS5, la recherche passe par LIKE.
function checkSearchIndex(database: SQLiteDatabase) {
  try {
    searchIndexed = hasSearchIndex(database);
    if (searchIndexed && searchIndexIsStale(database)) database.withTransactionSync(() => rebuildSearchIndex(database));
  } catch {
    searchIndexed = false;
  }
}

export type SearchHit = { id: string; contact: string; mine: number; text: string; created_at: number };

// Les messages texte qui contiennent tous les mots cherchés (début de mot, sans casse ni accents), du
// plus récent au plus ancien. contact : dans une seule conversation.
export function searchMessages(query: string, contact?: string, limit = 60): SearchHit[] {
  const columns = 'm.id, m.contact, m.mine, m.text, m.created_at';
  const scope = contact ? 'AND m.contact = ?' : '';
  const scopeArgs = contact ? [contact] : [];
  const match = ftsQuery(query);
  if (searchIndexed && match) {
    try {
      return db().getAllSync<SearchHit>(
        `SELECT ${columns} FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE f.text MATCH ? ${scope} AND m.status != 'scheduled' ORDER BY m.created_at DESC LIMIT ?`,
        match,
        ...scopeArgs,
        limit,
      );
    } catch {
      // Index illisible : la recherche simple prend le relais.
    }
  }
  if (!query.trim()) return [];
  return db().getAllSync<SearchHit>(
    `SELECT ${columns} FROM messages m WHERE m.kind = 'text' AND m.text LIKE ? ESCAPE '\\' ${scope} AND m.status != 'scheduled' ORDER BY m.created_at DESC LIMIT ?`,
    likePattern(query),
    ...scopeArgs,
    limit,
  );
}

// Renvoie false si le message existait déjà.
export function addMessage(message: NewMessage): boolean {
  // INSERT OR IGNORE : un message renvoyé après une coupure n'apparaît pas en double.
  const result = db().runSync(
    `INSERT OR IGNORE INTO messages (id, contact, mine, text, status, created_at, kind, file_uri, file_size, file_mime, file_key, reply_to, from_camera, forwarded, conn_session, meta, album, expires_at, view_once)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    message.id,
    message.contact,
    message.mine,
    message.text,
    message.status,
    message.created_at,
    message.kind ?? 'text',
    message.file_uri ?? null,
    message.file_size ?? null,
    message.file_mime ?? null,
    encryptFileKey(message.file_key),
    message.reply_to ?? null,
    message.from_camera ?? 0,
    message.forwarded ?? 0,
    message.conn_session ?? null,
    message.meta ?? null,
    message.album ?? null,
    message.expires_at ?? null,
    message.view_once ?? 0,
  );
  return result.changes > 0;
}

// Position en direct (lot 4.8) : la nouvelle position remplace l'ancienne dans le même message.
export function setLocationText(id: string, contact: string, mine: number, text: string) {
  db().runSync("UPDATE messages SET text = ? WHERE id = ? AND contact = ? AND mine = ? AND kind = 'location'", text, id, contact, mine);
}

// --- Éphémères et vue unique (lot 4.7) ---

// Les messages dont l'heure d'effacement est passée. Un message à moi pas encore parti (contact hors
// ligne plus longtemps que le minuteur) attend d'être reçu : il s'efface d'ici juste après, et sa durée
// de vie repart de la réception chez le contact. Un message éphémère n'est donc jamais perdu en route.
export function getExpiredMessages(now: number): { id: string; contact: string }[] {
  return db().getAllSync<{ id: string; contact: string }>(
    "SELECT id, contact FROM messages WHERE expires_at IS NOT NULL AND expires_at <= ? AND NOT (mine = 1 AND status = 'sending')",
    now,
  );
}

// Média à vue unique ouvert (chez le destinataire) ou vu par l'autre (chez l'expéditeur).
export function markOnceOpened(id: string, contact: string) {
  db().runSync('UPDATE messages SET view_once = 2 WHERE id = ? AND contact = ? AND view_once = 1', id, contact);
}

// Efface le fichier d'un message, qui reste dans la conversation sans lui.
export function dropMessageFile(id: string, contact: string) {
  const uri = db().getFirstSync<{ file_uri: string | null }>('SELECT file_uri FROM messages WHERE id = ? AND contact = ?', id, contact)?.file_uri;
  if (!uri) return;
  deleteFileAndKey(uri);
  db().runSync('UPDATE messages SET file_uri = NULL WHERE id = ? AND contact = ?', id, contact);
}

// Les médias à vue unique dont le fichier n'a plus à rester : les miens une fois reçus par l'autre,
// les siens une fois ouverts (app fermée pendant l'affichage, par exemple).
export function getSpentOnce(): { id: string; contact: string }[] {
  return db().getAllSync<{ id: string; contact: string }>(
    "SELECT id, contact FROM messages WHERE view_once > 0 AND file_uri IS NOT NULL AND ((mine = 1 AND status IN ('delivered', 'read')) OR (mine = 0 AND view_once = 2))",
  );
}

// "mine" vérifie l'auteur : un téléphone ne peut modifier que ses propres messages, ici comme chez l'autre.
export function editMessage(id: string, contact: string, mine: number, text: string) {
  // L'aperçu de lien de l'ancien texte ne vaut plus pour le nouveau. Un message pas encore distribué
  // sera rechiffré avec son nouveau texte.
  db().runSync(
    "UPDATE messages SET text = ?, edited = 1, meta = NULL, sealed_packet = NULL WHERE id = ? AND contact = ? AND mine = ? AND kind = 'text'",
    text,
    id,
    contact,
    mine,
  );
}

// --- Messages en attente ---

// Un essai est réellement parti (envoi direct, push accepté, dépôt dans le relais). Rien n'est noté
// quand l'envoi échoue sur le téléphone : c'est ce qui distingue « pas encore envoyé » d'« en attente ».
export function recordAttempt(id: string, contact: string, at = Date.now()) {
  db().runSync(
    "UPDATE messages SET last_attempt_at = ?, attempts = attempts + 1 WHERE id = ? AND contact = ? AND mine = 1 AND status NOT IN ('delivered', 'read', 'refused', 'scheduled')",
    at,
    id,
    contact,
  );
}

// Relu dans la base, pas dans un message lu plus tôt : deux envois en parallèle (direct et push) ne
// chiffrent jamais deux fois le même message.
export function getSealedPacket(id: string, contact: string): string | null {
  return db().getFirstSync<{ sealed_packet: string | null }>('SELECT sealed_packet FROM messages WHERE id = ? AND contact = ? AND mine = 1', id, contact)?.sealed_packet ?? null;
}

export function setSealedPacket(id: string, contact: string, packet: string) {
  db().runSync("UPDATE messages SET sealed_packet = ? WHERE id = ? AND contact = ? AND mine = 1 AND status NOT IN ('delivered', 'read')", packet, id, contact);
}

// Session changée (passage en v2, réparation) : ce qui attend sera rechiffré avec la nouvelle.
export function clearSealedPackets(contact: string) {
  db().runSync('UPDATE messages SET sealed_packet = NULL WHERE contact = ? AND mine = 1 AND sealed_packet IS NOT NULL', contact);
}

// Les paquets déjà traités sont gardés 60 jours : un renvoi arrive bien avant.
const RECEIVED_PACKET_MS = 60 * 24 * 3600 * 1000;

export function findReceivedPacket(contact: string, fingerprint: string): string | null {
  return db().getFirstSync<{ message_id: string }>('SELECT message_id FROM received_packets WHERE contact = ? AND fingerprint = ?', contact, fingerprint)?.message_id ?? null;
}

export function rememberReceivedPacket(contact: string, fingerprint: string, messageId: string) {
  const now = Date.now();
  db().runSync('INSERT OR IGNORE INTO received_packets (contact, fingerprint, message_id, at) VALUES (?, ?, ?, ?)', contact, fingerprint, messageId, now);
  db().runSync('DELETE FROM received_packets WHERE at < ?', now - RECEIVED_PACKET_MS);
}

export function setReaction(id: string, contact: string, column: 'my_reaction' | 'their_reaction', emoji: string | null) {
  db().runSync(`UPDATE messages SET ${column} = ?, ${column}_at = ? WHERE id = ? AND contact = ?`, emoji, emoji ? Date.now() : null, id, contact);
}

// Retire les messages système d'un type (le bouton « Réparer » une fois la session réparée).
export function deleteSystemMessages(contact: string, text: string) {
  db().runSync("DELETE FROM messages WHERE contact = ? AND kind = 'system' AND text = ?", contact, text);
}

export function deleteMessage(id: string, contact: string, mine?: number) {
  const message = getMessage(id, contact);
  if (!message || (mine !== undefined && message.mine !== mine)) return;
  if (message.file_uri) deleteFileAndKey(message.file_uri);
  db().runSync('DELETE FROM messages WHERE id = ? AND contact = ?', id, contact);
}

export function addOutboxEvent(id: string, contact: string, payload: string) {
  db().runSync('INSERT INTO outbox (id, contact, payload, created_at) VALUES (?, ?, ?, ?)', id, contact, payload, Date.now());
}

export function getOutboxEvents(contact: string): OutboxEvent[] {
  return db().getAllSync<OutboxEvent>('SELECT id, payload, created_at FROM outbox WHERE contact = ? ORDER BY created_at', contact);
}

export function removeOutboxEvent(id: string, contact: string) {
  db().runSync('DELETE FROM outbox WHERE id = ? AND contact = ?', id, contact);
}

export function setFileKey(id: string, contact: string, key: string) {
  db().runSync('UPDATE messages SET file_key = ? WHERE id = ? AND contact = ?', encryptFileKey(key), id, contact);
}

export function setFileSize(id: string, contact: string, size: number) {
  db().runSync('UPDATE messages SET file_size = ? WHERE id = ? AND contact = ?', size, id, contact);
}

// La clé d'un fichier n'est déchiffrée que là où le transfert en a besoin ; les listes l'ignorent.
function withFileKey(message: Message): Message {
  return message.file_key ? { ...message, file_key: decryptFileKey(message.file_key) } : message;
}

function withoutFileKey(message: Message): Message {
  return message.file_key ? { ...message, file_key: null } : message;
}

export function getMessage(id: string, contact: string): Message | null {
  const message = db().getFirstSync<Message>('SELECT * FROM messages WHERE id = ? AND contact = ?', id, contact);
  return message && withFileKey(message);
}

// Fichier reçu en entier : sa clé ne sert plus, elle est effacée.
export function finishIncomingFile(id: string, contact: string, status: MessageStatus) {
  db().runSync("UPDATE messages SET status = ?, file_key = NULL WHERE id = ? AND contact = ? AND mine = 0 AND status = 'receiving'", status, id, contact);
}

// Un fichier reçu passe d'un état à l'autre (proposé → en cours, ou → refusé), seulement depuis l'état attendu.
export function setIncomingStatus(id: string, contact: string, from: MessageStatus, to: MessageStatus) {
  const clearKey = to === 'refused' ? ', file_key = NULL' : '';
  db().runSync(`UPDATE messages SET status = ?${clearKey} WHERE id = ? AND contact = ? AND mine = 0 AND status = ?`, to, id, contact, from);
}

// L'autre a refusé mon fichier : il ne sera plus proposé.
export function markRefused(id: string, contact: string) {
  db().runSync("UPDATE messages SET status = 'refused', file_key = NULL WHERE id = ? AND contact = ? AND mine = 1 AND status = 'sending'", id, contact);
}

// La place que prennent déjà les fichiers en cours de réception chez ce contact.
export function getPendingIncomingBytes(contact: string): number {
  return (
    db().getFirstSync<{ total: number | null }>("SELECT SUM(file_size) AS total FROM messages WHERE contact = ? AND mine = 0 AND status = 'receiving'", contact)
      ?.total ?? 0
  );
}

// Contacts, dans l'ordre où ils ont été ajoutés (src/storage.ts garde la même interface qu'avant).
// pending : on a envoyé une demande, le contact ne l'a pas encore acceptée.
export type ContactRow = { public_key: string; name: string; state?: 'active' | 'pending'; verified?: number };

export function getContactRows(): ContactRow[] {
  return db().getAllSync<ContactRow>("SELECT public_key, name, state, verified FROM contacts WHERE state IN ('active', 'pending') ORDER BY created_at, rowid");
}

// Le contact a accepté notre demande (ou nous a ajouté de son côté).
export function activateContact(contact: string): boolean {
  return db().runSync("UPDATE contacts SET state = 'active' WHERE public_key = ? AND state = 'pending'", contact).changes > 0;
}

// Vérifié : le code a été confirmé sur la fiche, ou les deux téléphones se sont scannés face à face.
export function setContactVerified(contact: string): boolean {
  return db().runSync('UPDATE contacts SET verified = 1 WHERE public_key = ? AND verified = 0', contact).changes > 0;
}

export function getContactState(contact: string): 'active' | 'pending' | null {
  return db().getFirstSync<{ state: 'active' | 'pending' }>('SELECT state FROM contacts WHERE public_key = ?', contact)?.state ?? null;
}

// --- Demandes de pairing reçues ---

export type PairingRequest = { id: string; from_key: string; name: string; at: number };

// Renvoie false si une demande de cette clé attendait déjà (on garde la plus récente).
export function addPairingRequest(request: PairingRequest) {
  db().runSync("DELETE FROM pairing_requests WHERE from_key = ? AND state = 'pending'", request.from_key);
  db().runSync("INSERT OR REPLACE INTO pairing_requests (id, from_key, name, at, state) VALUES (?, ?, ?, ?, 'pending')", request.id, request.from_key, request.name, request.at);
}

// Les demandes en attente de moins de 7 jours, les plus récentes d'abord.
export function getPendingRequests(): PairingRequest[] {
  return db().getAllSync<PairingRequest>(
    "SELECT id, from_key, name, at FROM pairing_requests WHERE state = 'pending' AND at > ? ORDER BY at DESC",
    Date.now() - REQUEST_EXPIRY_MS,
  );
}

export function setRequestState(fromKey: string, state: 'accepted' | 'declined') {
  db().runSync("UPDATE pairing_requests SET state = ? WHERE from_key = ? AND state = 'pending'", state, fromKey);
}

// --- Clés bloquées ---

export function blockKey(key: string) {
  db().runSync('INSERT OR REPLACE INTO blocked_keys (key, at) VALUES (?, ?)', key, Date.now());
}

export function unblockKey(key: string) {
  db().runSync('DELETE FROM blocked_keys WHERE key = ?', key);
}

export function isBlocked(key: string) {
  return db().getFirstSync('SELECT 1 FROM blocked_keys WHERE key = ?', key) !== null;
}

export type BlockedKey = { key: string; at: number; name: string | null };

// Avec le pseudo de la dernière demande reçue de cette clé, pour reconnaître qui on a bloqué.
export function getBlockedKeys(): BlockedKey[] {
  return db().getAllSync<BlockedKey>(
    'SELECT b.key, b.at, (SELECT name FROM pairing_requests WHERE from_key = b.key ORDER BY at DESC LIMIT 1) AS name FROM blocked_keys b ORDER BY b.at DESC',
  );
}

// Remplace la liste entière en gardant la date d'ajout (et l'épinglage) des contacts déjà connus.
export function replaceContactRows(contacts: ContactRow[]) {
  const database = db();
  database.withTransactionSync(() => {
    const keys = contacts.map((contact) => contact.public_key);
    database.runSync(`DELETE FROM contacts WHERE public_key NOT IN (${keys.map(() => '?').join(', ') || "''"})`, ...keys);
    const now = Date.now();
    contacts.forEach((contact, index) => {
      database.runSync(
        'INSERT INTO contacts (public_key, name, created_at, state) VALUES (?, ?, ?, ?) ON CONFLICT(public_key) DO UPDATE SET name = excluded.name, state = excluded.state',
        contact.public_key,
        contact.name,
        now + index,
        contact.state ?? 'active',
      );
    });
  });
}

// Ce que montre la notification d'une conversation : à partir du plus ancien message reçu non lu,
// les messages des deux côtés (nos réponses depuis la notification y apparaissent), au plus 8.
// Photos, vidéos et fichiers échangés avec un contact (pas les vocaux), du plus récent au plus ancien.
// Les partages de position, tous contacts confondus, du plus récent au plus ancien (carte des contacts).
// Le texte de chacun est la dernière position reçue ; le tri « en cours ou terminé » se fait à l'affichage.
export function getLocationMessages(): Message[] {
  return db().getAllSync<Message>("SELECT * FROM messages WHERE kind = 'location' ORDER BY created_at DESC LIMIT 200");
}

export function getMediaMessages(contact: string): Message[] {
  return db().getAllSync<Message>(
    "SELECT * FROM messages WHERE contact = ? AND kind IN ('image', 'video', 'file') AND file_uri IS NOT NULL AND view_once = 0 ORDER BY created_at DESC",
    contact,
  );
}

// Messages épinglés d'une conversation, du plus récent au plus ancien (au plus 3, partagés avec le contact).
export const MAX_PINNED_MESSAGES = 3;

export function getPinnedMessages(contact: string): Message[] {
  return db()
    .getAllSync<Message>('SELECT * FROM messages WHERE contact = ? AND pinned > 0 ORDER BY pinned DESC LIMIT ?', contact, MAX_PINNED_MESSAGES)
    .map(withoutFileKey);
}

export function setMessagePinned(id: string, contact: string, pinned: boolean) {
  db().runSync('UPDATE messages SET pinned = ? WHERE id = ? AND contact = ?', pinned ? Date.now() : 0, id, contact);
  // Au-delà de la limite, le plus ancien épinglage saute.
  db().runSync(
    'UPDATE messages SET pinned = 0 WHERE contact = ? AND pinned > 0 AND id NOT IN (SELECT id FROM messages WHERE contact = ? AND pinned > 0 ORDER BY pinned DESC LIMIT ?)',
    contact,
    contact,
    MAX_PINNED_MESSAGES,
  );
}

// since : un fichier proposé (statut offered, jamais « non lu ») qui doit quand même prévenir.
export function getNotificationMessages(contact: string, since?: number): Message[] {
  const unread = db().getFirstSync<{ at: number | null }>(
    "SELECT MIN(created_at) AS at FROM messages WHERE contact = ? AND mine = 0 AND status = 'delivered' AND kind NOT IN ('system', 'avatar')",
    contact,
  )?.at;
  const firstUnread = since === undefined ? unread : Math.min(unread ?? since, since);
  if (firstUnread == null) return [];
  return db()
    .getAllSync<Message>(
      "SELECT * FROM messages WHERE contact = ? AND created_at >= ? AND kind NOT IN ('system', 'avatar') ORDER BY created_at DESC LIMIT 8",
      contact,
      firstUnread,
    )
    .reverse();
}

// --- Relais des fichiers (lot 7) ---

// Un envoi par le relais : reprend au dernier morceau envoyé, même après fermeture de l'app.
export type RelayUpload = { file_id: string; message_id: string; contact: string; parts_done: number; state: 'uploading' | 'uploaded'; size: number };

export function getUpload(messageId: string, contact: string): RelayUpload | null {
  return db().getFirstSync<RelayUpload>('SELECT file_id, message_id, contact, parts_done, state, size FROM uploads WHERE message_id = ? AND contact = ?', messageId, contact);
}

export function saveUpload(upload: RelayUpload) {
  db().runSync(
    'INSERT OR REPLACE INTO uploads (file_id, message_id, contact, parts_done, state, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    upload.file_id,
    upload.message_id,
    upload.contact,
    upload.parts_done,
    upload.state,
    upload.size,
    Date.now(),
  );
}

export function deleteUpload(messageId: string, contact: string) {
  db().runSync('DELETE FROM uploads WHERE message_id = ? AND contact = ?', messageId, contact);
}

// Un fichier qui attend dans le relais, à télécharger.
export type RelayIncoming = { file_id: string; contact: string; message_id: string; size: number };

export function addRelayIncoming(incoming: RelayIncoming) {
  db().runSync(
    "INSERT OR REPLACE INTO relay_incoming (file_id, contact, message_id, state, size) VALUES (?, ?, ?, 'pending', ?)",
    incoming.file_id,
    incoming.contact,
    incoming.message_id,
    incoming.size,
  );
}

// Un texte trop long pour un push, qui attend dans le relais : sa clé est gardée jusqu'au téléchargement.
export type RelayText = { file_id: string; contact: string; message_id: string; key: string };

export function addRelayText(incoming: RelayText) {
  db().runSync(
    "INSERT OR REPLACE INTO relay_incoming (file_id, contact, message_id, state, size, key) VALUES (?, ?, ?, 'text', 0, ?)",
    incoming.file_id,
    incoming.contact,
    incoming.message_id,
    incoming.key,
  );
}

export function getRelayTexts(): RelayText[] {
  return db().getAllSync<RelayText>("SELECT file_id, contact, message_id, key FROM relay_incoming WHERE state = 'text' AND key IS NOT NULL");
}

export function getRelayIncoming(messageId: string, contact: string): RelayIncoming | null {
  return db().getFirstSync<RelayIncoming>('SELECT file_id, contact, message_id, size FROM relay_incoming WHERE message_id = ? AND contact = ?', messageId, contact);
}

// les fichiers du relais dont la réception a commencé mais n'a pas fini (app rendormie en
// plein téléchargement) : ils reprennent à la prochaine ouverture.
export function getStalledRelayDownloads(): { contact: string; message_id: string }[] {
  return db().getAllSync<{ contact: string; message_id: string }>(
    "SELECT r.contact, r.message_id FROM relay_incoming r JOIN messages m ON m.id = r.message_id AND m.contact = r.contact WHERE (r.state IS NULL OR r.state != 'text') AND m.mine = 0 AND m.status = 'receiving'",
  );
}

export function deleteRelayIncoming(messageId: string, contact: string) {
  db().runSync('DELETE FROM relay_incoming WHERE message_id = ? AND contact = ?', messageId, contact);
}

// Ce que ce contact a fait de son côté : il nous a supprimé ou bloqué. null : rien de particulier.
export type PeerState = 'removed' | 'blocked';

export function getPeerState(contact: string): PeerState | null {
  const state = getSetting(`peer_state.${contact}`);
  return state === 'removed' || state === 'blocked' ? state : null;
}

export function setPeerState(contact: string, state: PeerState | null) {
  setSetting(`peer_state.${contact}`, state);
}

// Messages reçus pas encore lus, par contact (calculé depuis la base : exact après un redémarrage).
export function getUnreadCounts(): Map<string, number> {
  const rows = db().getAllSync<{ contact: string; count: number }>(
    "SELECT contact, COUNT(*) AS count FROM messages WHERE mine = 0 AND status = 'delivered' AND kind NOT IN ('system', 'avatar') GROUP BY contact",
  );
  return new Map(rows.map((row) => [row.contact, row.count]));
}

// Conversations épinglées, dans l'ordre où elles ont été épinglées.
export function getPinnedOrder(): string[] {
  return db()
    .getAllSync<{ public_key: string }>('SELECT public_key FROM contacts WHERE pinned = 1 ORDER BY pin_order, rowid')
    .map((row) => row.public_key);
}

export const MAX_PINNED = 3;

// Renvoie false si la limite de 3 épingles est atteinte.
export function setPinned(contact: string, pinned: boolean): boolean {
  if (!pinned) {
    db().runSync('UPDATE contacts SET pinned = 0, pin_order = NULL WHERE public_key = ?', contact);
    return true;
  }
  if (getPinnedOrder().length >= MAX_PINNED) return false;
  const next = (db().getFirstSync<{ top: number | null }>('SELECT MAX(pin_order) AS top FROM contacts')?.top ?? 0) + 1;
  db().runSync('UPDATE contacts SET pinned = 1, pin_order = ? WHERE public_key = ?', next, contact);
  return true;
}

export function getPinnedContacts(): Set<string> {
  return new Set(db().getAllSync<{ public_key: string }>('SELECT public_key FROM contacts WHERE pinned = 1').map((row) => row.public_key));
}

// Les contacts avec qui un message a été échangé depuis `since`.
export function getRecentContacts(since: number): Set<string> {
  return new Set(db().getAllSync<{ contact: string }>('SELECT DISTINCT contact FROM messages WHERE created_at > ?', since).map((row) => row.contact));
}

// États du double ratchet, déjà chiffrés par l'appelant (src/storage.ts).
export function getRatchetRow(contact: string): string | null {
  return db().getFirstSync<{ state: string }>('SELECT state FROM ratchets WHERE contact = ?', contact)?.state ?? null;
}

export function deleteRatchetRow(contact: string) {
  db().runSync('DELETE FROM ratchets WHERE contact = ?', contact);
}

export function setRatchetRow(contact: string, state: string) {
  db().runSync('INSERT OR REPLACE INTO ratchets (contact, state, updated_at) VALUES (?, ?, ?)', contact, state, Date.now());
}

export function getSetting(key: string): string | null {
  return db().getFirstSync<{ value: string | null }>('SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
}

export function setSetting(key: string, value: string | null) {
  db().runSync('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, value);
}

// Brouillon d'une conversation (affiché à la place du dernier message dans la liste).
export function getDraft(contact: string): string {
  return getSetting(`draft.${contact}`) ?? '';
}

export function setDraft(contact: string, text: string) {
  setSetting(`draft.${contact}`, text.trim() ? text : null);
}

// Types de messages dont la conversation ne prévient plus (réglage local, par conversation).
export function getMutedKinds(contact: string): MessageKind[] {
  try {
    return JSON.parse(getSetting(`notif_muted.${contact}`) ?? '[]');
  } catch {
    return [];
  }
}

export function setMutedKinds(contact: string, kinds: MessageKind[]) {
  setSetting(`notif_muted.${contact}`, kinds.length ? JSON.stringify(kinds) : null);
}

export function getConversationSettings(contact: string): ConversationSettings {
  return (
    db().getFirstSync<ConversationSettings>('SELECT my_bubble, their_bubble, wallpaper_uri, ephemeral FROM conversation_settings WHERE contact = ?', contact) ?? {
      my_bubble: null,
      their_bubble: null,
      wallpaper_uri: null,
      ephemeral: null,
    }
  );
}

export function setConversationSetting(contact: string, column: keyof ConversationSettings, value: string | number | null) {
  db().runSync('INSERT OR IGNORE INTO conversation_settings (contact) VALUES (?)', contact);
  db().runSync(`UPDATE conversation_settings SET ${column} = ? WHERE contact = ?`, value, contact);
}

export function getContactProfile(contact: string): ContactProfile {
  return (
    db().getFirstSync<ContactProfile>('SELECT name, photo_uri, sent_version FROM contact_profiles WHERE contact = ?', contact) ?? {
      name: null,
      photo_uri: null,
      sent_version: null,
    }
  );
}

export function setContactProfileField(contact: string, column: keyof ContactProfile, value: string | null) {
  db().runSync('INSERT OR IGNORE INTO contact_profiles (contact) VALUES (?)', contact);
  db().runSync(`UPDATE contact_profiles SET ${column} = ? WHERE contact = ?`, value, contact);
}

// Efface les anciennes photos de profil de cette conversation, sauf celle qu'on vient de recevoir.
export function deleteOldAvatars(contact: string, mine: number, keepId: string | null) {
  db().getAllSync<{ id: string }>("SELECT id FROM messages WHERE contact = ? AND kind = 'avatar' AND mine = ?", contact, mine)
    .filter((row) => row.id !== keepId)
    .forEach((row) => deleteMessage(row.id, contact));
}


// Le texte montré sur l'accueil et dans les notifications.
const KIND_LABELS: Partial<Record<MessageKind, string>> = { image: t('apercu.photo'), video: t('apercu.video'), audio: t('apercu.vocal'), file: t('apercu.fichier') };

export function describeMessage(message: Message): string {
  if (message.view_once) return message.kind === 'video' ? t('unique.video') : t('unique.photo');
  if (message.kind === 'location') return t('position.titre');
  if (message.kind === 'system' && parseEphemeralSystem(message.text) !== null) return parseEphemeralSystem(message.text) ? t('ephemere.apercuActive') : t('ephemere.apercuCoupe');
  if (message.status === 'offered') return t('apercu.enAttente', { type: KIND_LABELS[message.kind] ?? t('apercu.fichier'), taille: formatSize(message.file_size ?? 0) });
  if (message.kind === 'wallpaper') return t('apercu.fondChange');
  if (message.kind === 'system' && message.text === UPDATE_REQUIRED) return t('chat.majRequise');
  if (message.kind === 'system' && message.text === SESSION_BROKEN) return t('apercu.sessionCassee');
  if (message.kind === 'system' && message.text === SESSION_REPAIRED) return t('apercu.sessionReparee');
  if (message.kind === 'system' && message.text.startsWith('call:')) {
    const record = parseCallRecord(message.text);
    if (record) return callRecordText(record);
  }
  if (message.kind === 'system' && message.text.startsWith('saved:')) return message.text.includes(':video') ? t('apercu.videoEnregistree') : t('apercu.photoEnregistree');
  if (message.kind === 'system') return t('apercu.fondRetire');
  if (message.kind === 'image') return t('apercu.photo');
  if (message.kind === 'video') return t('apercu.video');
  if (message.kind === 'audio') return t('apercu.vocal');
  if (message.kind === 'file') return t('apercu.fichierNom', { nom: message.text });
  return message.text;
}

// Le token FCM du contact, reçu par la connexion chiffrée : il sert à le réveiller.
export function setContactToken(contact: string, token: string) {
  db().runSync('INSERT OR REPLACE INTO contact_tokens (contact, token) VALUES (?, ?)', contact, token);
}

export function deleteContactToken(contact: string) {
  db().runSync('DELETE FROM contact_tokens WHERE contact = ?', contact);
}

export function getContactToken(contact: string): string | null {
  return db().getFirstSync<{ token: string }>('SELECT token FROM contact_tokens WHERE contact = ?', contact)?.token ?? null;
}

// Les `limit` messages les plus récents (pagination : la conversation en demande plus en remontant).
// until : une fenêtre qui s'arrête à ce moment (saut vers un vieux message), sans charger tout ce qui
// est plus récent ; null pour les derniers messages.
export function getMessages(contact: string, limit = 200, until: number | null = null): Message[] {
  return (
    until === null
      ? db().getAllSync<Message>("SELECT * FROM messages WHERE contact = ? AND kind != 'avatar' ORDER BY created_at DESC LIMIT ?", contact, limit)
      : db().getAllSync<Message>("SELECT * FROM messages WHERE contact = ? AND kind != 'avatar' AND created_at <= ? ORDER BY created_at DESC LIMIT ?", contact, until, limit)
  ).map(withoutFileKey);
}

// La date du message à cette place depuis le bas (0 : le plus récent) ; null s'il n'y en a pas.
export function getMessageTimeAt(contact: string, position: number): number | null {
  return (
    db().getFirstSync<{ created_at: number }>("SELECT created_at FROM messages WHERE contact = ? AND kind != 'avatar' ORDER BY created_at DESC LIMIT 1 OFFSET ?", contact, position)
      ?.created_at ?? null
  );
}

// Fenêtre qui avance vers le bas : la date du count-ième message plus récent que after ; null s'il en
// reste moins (la fenêtre rejoint alors les derniers messages).
export function getNewerMessageTime(contact: string, after: number, count: number): number | null {
  return (
    db().getFirstSync<{ created_at: number }>(
      "SELECT created_at FROM messages WHERE contact = ? AND kind != 'avatar' AND created_at > ? ORDER BY created_at ASC LIMIT 1 OFFSET ?",
      contact,
      after,
      count - 1,
    )?.created_at ?? null
  );
}

// Combien de messages sont plus récents que celui-ci (sa place depuis le bas), -1 s'il n'existe pas.
export function getMessagePosition(contact: string, id: string): number {
  const message = db().getFirstSync<{ created_at: number }>('SELECT created_at FROM messages WHERE id = ? AND contact = ?', id, contact);
  if (!message) return -1;
  return (
    db().getFirstSync<{ count: number }>("SELECT COUNT(*) AS count FROM messages WHERE contact = ? AND kind != 'avatar' AND created_at > ?", contact, message.created_at)?.count ?? 0
  );
}

// --- Envoi programmé (lot 8.9) ---

// Un message programmé : il est rangé à son heure prévue et ne part pas avant.
export function addScheduledMessage(id: string, contact: string, text: string, at: number, replyTo: string | null) {
  db().runSync(
    "INSERT OR IGNORE INTO messages (id, contact, mine, text, status, created_at, kind, reply_to, scheduled_at) VALUES (?, ?, 1, ?, 'scheduled', ?, 'text', ?, ?)",
    id,
    contact,
    text,
    at,
    replyTo,
    at,
  );
}

export function getDueScheduled(now: number): { id: string; contact: string }[] {
  return db().getAllSync<{ id: string; contact: string }>("SELECT id, contact FROM messages WHERE status = 'scheduled' AND scheduled_at <= ?", now);
}

// L'heure est venue (ou « envoyer maintenant ») : le message part, daté de son vrai départ.
export function releaseScheduled(id: string, contact: string, now: number, session: number) {
  db().runSync(
    "UPDATE messages SET status = 'sending', created_at = ?, scheduled_at = NULL, conn_session = ? WHERE id = ? AND contact = ? AND status = 'scheduled'",
    now,
    session,
    id,
    contact,
  );
}

export function getUndelivered(contact: string): Message[] {
  return db().getAllSync<Message>(
    "SELECT * FROM messages WHERE contact = ? AND mine = 1 AND status NOT IN ('delivered', 'read', 'refused', 'scheduled') ORDER BY created_at",
    contact,
  ).map(withFileKey);
}

export function getPendingReadReceipts(contact: string): Message[] {
  return db().getAllSync<Message>("SELECT * FROM messages WHERE contact = ? AND mine = 0 AND status = 'read-pending'", contact).map(withoutFileKey);
}

export function markConversationRead(contact: string) {
  db().runSync("UPDATE messages SET status = 'read-pending' WHERE contact = ? AND mine = 0 AND status = 'delivered'", contact);
}

// Les messages reçus que j'ai lus (id, date, statut) : de quoi retrouver mon curseur de lecture.
export function getReadMessages(contact: string): { id: string; created_at: number; mine: number; status: string }[] {
  return db().getAllSync("SELECT id, created_at, mine, status FROM messages WHERE contact = ? AND mine = 0 AND status IN ('read', 'read-pending') ORDER BY created_at DESC LIMIT 1", contact);
}

// Curseur reçu : tous mes messages jusqu'à celui-là sont lus, en une seule requête (rien ne reste à
// moitié si l'app s'arrête). Un curseur plus ancien que ce qui est déjà lu ne change rien.
export function markSentReadUpTo(contact: string, messageId: string): string[] {
  const target = db().getFirstSync<{ created_at: number }>('SELECT created_at FROM messages WHERE id = ? AND contact = ? AND mine = 1', messageId, contact);
  if (!target) return [];
  const where = "contact = ? AND mine = 1 AND created_at <= ? AND (status = 'delivered' OR (status = 'sending' AND kind = 'text'))";
  const ids = db().getAllSync<{ id: string }>(`SELECT id FROM messages WHERE ${where}`, contact, target.created_at).map((row) => row.id);
  if (ids.length === 0) return [];
  db().runSync(`UPDATE messages SET status = 'read', file_key = NULL, sealed_packet = NULL, last_attempt_at = NULL, attempts = 0 WHERE ${where}`, contact, target.created_at);
  return ids;
}

export function setReadReceiptSent(id: string, contact: string) {
  db().runSync("UPDATE messages SET status = 'read' WHERE id = ? AND contact = ? AND mine = 0", id, contact);
}

// Le dernier vrai message (aperçu de l'accueil) : les lignes « messages éphémères » n'en sont pas.
export function getLastMessage(contact: string): Message | null {
  const message = db().getFirstSync<Message>(
    "SELECT * FROM messages WHERE contact = ? AND kind != 'avatar' AND status != 'scheduled' AND NOT (kind = 'system' AND text LIKE 'ephemeral:%') ORDER BY created_at DESC LIMIT 1",
    contact,
  );
  return message && withoutFileKey(message);
}

// La dernière ligne de la conversation, quelle qu'elle soit (sert à fusionner les lignes éphémères).
export function getLastLine(contact: string): Message | null {
  const message = db().getFirstSync<Message>("SELECT * FROM messages WHERE contact = ? AND kind != 'avatar' ORDER BY created_at DESC LIMIT 1", contact);
  return message && withoutFileKey(message);
}

// "read" ne redescend jamais : un accusé de réception en retard ne doit pas l'écraser.
// Une fois livré, un fichier n'a plus besoin de sa clé : elle est effacée.
export function setStatus(id: string, contact: string, status: 'delivered' | 'read') {
  db().runSync(
    "UPDATE messages SET status = ?, file_key = NULL, sealed_packet = NULL, last_attempt_at = NULL, attempts = 0 WHERE id = ? AND contact = ? AND mine = 1 AND status != 'read'",
    status,
    id,
    contact,
  );
}

// --- Stockage (lot 8.6) ---

// Les médias qu'on peut libérer : pas ceux en cours d'envoi ou de réception.
const MEDIA_KINDS = "('image', 'video', 'audio', 'file')";
const MEDIA_FREEABLE = `file_uri IS NOT NULL AND kind IN ${MEDIA_KINDS} AND status NOT IN ('sending', 'receiving', 'offered')`;

export type MediaUsage = { contact: string; bytes: number; count: number };

export function getMediaUsage(): MediaUsage[] {
  return db().getAllSync<MediaUsage>(
    `SELECT contact, COALESCE(SUM(file_size), 0) AS bytes, COUNT(*) AS count FROM messages WHERE ${MEDIA_FREEABLE} GROUP BY contact ORDER BY bytes DESC`,
  );
}

// La même place, par type de média (photos, vidéos, vocaux, fichiers), pour l'écran Stockage.
export type KindUsage = { kind: string; bytes: number };

export function getMediaUsageByKind(): KindUsage[] {
  return db().getAllSync<KindUsage>(`SELECT kind, COALESCE(SUM(file_size), 0) AS bytes FROM messages WHERE ${MEDIA_FREEABLE} GROUP BY kind`);
}

// Supprime les fichiers des médias d'une conversation (tous, ou ceux d'avant `before`) : les messages
// restent, affichés « Média supprimé ». Renvoie le nombre de médias supprimés.
export function deleteConversationMedia(contact: string, before = Number.MAX_SAFE_INTEGER): number {
  const rows = db().getAllSync<{ id: string; file_uri: string }>(
    `SELECT id, file_uri FROM messages WHERE contact = ? AND created_at < ? AND ${MEDIA_FREEABLE}`,
    contact,
    before,
  );
  for (const row of rows) {
    deleteFileAndKey(row.file_uri);
    db().runSync('UPDATE messages SET file_uri = NULL WHERE id = ? AND contact = ?', row.id, contact);
  }
  return rows.length;
}

// Nettoyage automatique : les médias de plus de `days` jours, dans toutes les conversations.
export function deleteOldMedia(days: number): number {
  const before = Date.now() - days * 24 * 3600 * 1000;
  const contacts = db().getAllSync<{ contact: string }>(`SELECT DISTINCT contact FROM messages WHERE created_at < ? AND ${MEDIA_FREEABLE}`, before);
  return contacts.reduce((total, { contact }) => total + deleteConversationMedia(contact, before), 0);
}

export function deleteMessages(contact: string) {
  db().getAllSync<{ file_uri: string }>('SELECT file_uri FROM messages WHERE contact = ? AND file_uri IS NOT NULL', contact).forEach(
    (row) => deleteFileAndKey(row.file_uri),
  );
  db().runSync('DELETE FROM messages WHERE contact = ?', contact);
  db().runSync('DELETE FROM contact_tokens WHERE contact = ?', contact);
  db().runSync('DELETE FROM outbox WHERE contact = ?', contact);
  db().runSync('DELETE FROM conversation_settings WHERE contact = ?', contact);
  db().runSync('DELETE FROM settings WHERE key = ?', `notif_muted.${contact}`);
  db().runSync('DELETE FROM contact_profiles WHERE contact = ?', contact);
  // Ses envois et téléchargements par le relais, ses demandes de pairing, son état.
  db().runSync('DELETE FROM uploads WHERE contact = ?', contact);
  db().runSync('DELETE FROM relay_incoming WHERE contact = ?', contact);
  db().runSync('DELETE FROM pairing_requests WHERE from_key = ?', contact);
  db().runSync('DELETE FROM settings WHERE key = ?', `peer_state.${contact}`);
  db().runSync('DELETE FROM settings WHERE key IN (?, ?)', `ephemeral_at.${contact}`, `ephemeral_last.${contact}`);
}

// --- Clés des fichiers de pear-files/ (lot 2.3) ---

// La clé (base64) du fichier id, null s'il n'en a pas (fichier d'avant le lot 2.3, encore en clair).
export function getStoreKey(id: string): string | null {
  const row = db().getFirstSync<{ key: string }>('SELECT key FROM file_keys WHERE id = ?', id);
  return row ? openStoreKey(row.key) : null;
}

export function setStoreKey(id: string, key: string) {
  db().runSync('INSERT OR REPLACE INTO file_keys (id, key) VALUES (?, ?)', id, sealStoreKey(key));
}

export function deleteStoreKey(id: string) {
  db().runSync('DELETE FROM file_keys WHERE id = ?', id);
}

// Les clés dont le fichier n'existe plus.
export function pruneStoreKeys(existing: Set<string>) {
  const stale = db().getAllSync<{ id: string }>('SELECT id FROM file_keys').filter((row) => !existing.has(row.id));
  if (stale.length === 0) return 0;
  db().withTransactionSync(() => {
    for (const row of stale) db().runSync('DELETE FROM file_keys WHERE id = ?', row.id);
  });
  return stale.length;
}

// Les fichiers qu'il ne faut pas toucher pendant la migration : réception pas finie.
export function getUnfinishedFileIds(): Set<string> {
  return new Set(
    db()
      .getAllSync<{ id: string }>("SELECT id FROM messages WHERE file_uri IS NOT NULL AND status IN ('receiving', 'offered')")
      .map((row) => row.id),
  );
}

export function deleteFileAndKey(uri: string) {
  deleteStoredFile(uri);
  const id = storedFileId(uri);
  if (id) deleteStoreKey(id);
}
