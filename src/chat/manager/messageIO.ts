import { AppState } from 'react-native';

import {
  describeMessage,
  getMutedKinds,
  setMessagePinned,
  activateContact,
  addMessage,
  addRelayText,
  deleteRelayIncoming,
  deleteUpload,
  findReceivedPacket,
  getRelayTexts,
  getPeerState,
  isBlocked,
  setPeerState,
  deleteMessage,
  deleteOldAvatars,
  editMessage,
  getMessage,
  markRefused,
  RelayText,
  rememberReceivedPacket,
  removeOutboxEvent,
  setContactProfileField,
  setContactToken,
  markOnceOpened,
  setConversationSetting,
  setReaction,
  setStatus,
  markSentReadUpTo,
  setSetting,
} from '../database';
import { CHUNK_BYTES, isValidFileId } from '../files';
import { encodeMeta, sanitizeMeta } from '../meta';

import { ChatCore } from './core';
import { showReactionNotification, showStatusNotification } from '../notifications';
import { t } from '../../i18n';
import { notifyMessage } from './notify';
import { addSystemMessage, applyEphemeral, flush } from './outbox';
import { expiryFor, validEphemeralSetting, validTtl } from '../ephemeral';
import { receiveLocation } from './location';
import { reshareProfile } from './profile';
import { deleteRelayText, downloadRelayText, isRelayTextOffer, receiveRelayOffer } from './relay';
import { receiveOnce } from '../packets';
import { decryptIncoming, receiveRekey, receiveRekeyAck, receiveRepair, receiveRepairAck } from './sessions';
import { queuePushAck } from './wake';
import { dropIncomingFile, receiveFileOffer, setProgress, streamFile } from './transfers';
import { AFTER_ACTIVITY_MS, asPayload, isCount, isSupportedVersion, UPDATE_REQUIRED, MAX_PROFILE_NAME_LENGTH, MAX_REACTION_LENGTH, MAX_SAVED_ID_LENGTH, MAX_TEXT_LENGTH, Payload } from './types';
import { log } from '../../log';

// L'état n'est enregistré que si le message est authentique : un message forgé ne change rien.
// Appelée pour ce qui arrive en direct comme pour ce qui arrive dans un push. Un texte renvoyé à
// l'identique (accusé perdu, « Réessayer ») est reconnu avant le déchiffrement, qui échouerait : il
// est seulement réacquitté (src/chat/packets.ts).
export function receiveRatchet(core: ChatCore, contact: string, envelope: unknown) {
  receiveOnce(
    { find: (fingerprint) => findReceivedPacket(contact, fingerprint), remember: (fingerprint, id) => rememberReceivedPacket(contact, fingerprint, id) },
    envelope,
    (id) => {
      if (!isBlocked(contact)) acknowledge(core, contact, { id });
    },
    () => openRatchet(core, contact, envelope),
  );
}

// Rend l'identifiant du texte reçu, s'il y en avait un.
function openRatchet(core: ChatCore, contact: string, envelope: unknown): string | null {
  const text = decryptIncoming(core, contact, envelope);
  // Un contact bloqué ne peut plus rien nous faire parvenir.
  if (isBlocked(contact)) return null;
  // Un message authentique de ce contact prouve qu'il nous a enregistré : la demande est acceptée.
  if (activateContact(contact)) {
    reshareProfile(core, contact);
    core.contactsChanged();
  }
  const message = asPayload(JSON.parse(text));
  if (message && !isSupportedVersion(message)) {
    // L'id du message (s'il existe) évite d'afficher l'avertissement deux fois pour un même envoi.
    const id = typeof message.id === 'string' ? `${UPDATE_REQUIRED}:${message.id}` : undefined;
    addSystemMessage(contact, 0, UPDATE_REQUIRED, id);
    core.notify();
    return null;
  }
  if (message?.type === 'message') return receiveText(core, contact, message);
  if (message?.type === 'file-offer') receiveFileOffer(core, contact, message);
  else if (message?.type === 'event') receiveEvent(core, contact, message);
  else if (message?.type === 'acks') receiveAcks(core, contact, message);
  else if (message?.type === 'status') receiveStatus(core, contact, message);
  else if (message?.type === 'location') receiveLocation(core, contact, message);
  else if (message?.type === 'rekey') receiveRekey(core, contact, message);
  else if (message?.type === 'rekey-ack') receiveRekeyAck(core, contact, message);
  return null;
}

// L'autre nous a supprimé, bloqué ou débloqué : la conversation l'affiche, et on prévient par une notification.
function receiveStatus(core: ChatCore, contact: string, data: Payload) {
  if (data.state !== 'removed' && data.state !== 'blocked' && data.state !== 'unblocked') return;
  setPeerState(contact, data.state === 'unblocked' ? null : data.state);
  if (data.state !== 'unblocked') showStatusNotification(contact, core.names.get(contact) ?? 'Pear', data.state).catch((e) => log.warn('notification', e));
  core.notify();
}

// Confirme la réception : en direct si la connexion est ouverte, sinon par push.
function acknowledge(core: ChatCore, contact: string, ack: { id?: string; eventId?: string }) {
  const peer = core.links.get(contact)?.peer;
  if (peer?.isOpen()) peer.send(ack.id ? { type: 'ack', id: ack.id } : { type: 'event-ack', id: ack.eventId });
  else queuePushAck(core, contact, ack);
}

// Accusés arrivés par push (l'autre téléphone a reçu nos messages sans connexion directe).
function receiveAcks(core: ChatCore, contact: string, data: Payload) {
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 100) : []);
  for (const id of strings(data.ids)) {
    setStatus(id, contact, 'delivered');
    deleteUpload(id, contact);
  }
  for (const id of strings(data.events)) removeOutboxEvent(id, contact);
  core.notify();
}

// Refaire la même action ne change rien : un événement renvoyé après une coupure est sans danger.
function receiveEvent(core: ChatCore, contact: string, data: Payload) {
  if (typeof data.eventId !== 'string' || typeof data.id !== 'string') return;
  if (data.action === 'edit' && typeof data.text === 'string') {
    editMessage(data.id, contact, 0, data.text.slice(0, MAX_TEXT_LENGTH));
  } else if (data.action === 'react' && (data.emoji === null || (typeof data.emoji === 'string' && data.emoji.length <= MAX_REACTION_LENGTH))) {
    setReaction(data.id, contact, 'their_reaction', data.emoji);
    // Une réaction à un de mes messages fait une notification, sauf si ce type de message est coupé.
    const liked = data.emoji ? getMessage(data.id, contact) : null;
    if (liked?.mine === 1 && AppState.currentState !== 'active' && !getMutedKinds(contact).includes(liked.kind)) {
      const name = core.names.get(contact) ?? 'Pear';
      showReactionNotification(
        contact,
        data.emoji === '❤️' ? t('reactions.notifAime', { nom: name }) : t('reactions.notifReaction', { nom: name, emoji: data.emoji as string }),
        liked.kind === 'text' ? liked.text.slice(0, 80) : describeMessage(liked),
      ).catch((e) => log.warn('notification', e));
    }
  } else if (data.action === 'delete' && getMessage(data.id, contact)?.mine === 0) {
    dropIncomingFile(core, contact, data.id);
    deleteMessage(data.id, contact, 0);
  } else if (data.action === 'pin' && typeof data.pinned === 'boolean') {
    setMessagePinned(data.id, contact, data.pinned);
  } else if (data.action === 'wallpaper-clear') {
    setConversationSetting(contact, 'wallpaper_uri', null);
    addSystemMessage(contact, 0);
  } else if (data.action === 'saved') {
    const original = getMessage(data.id, contact);
    // eventId sert d'identifiant : un événement renvoyé après un accusé perdu ne s'affiche qu'une fois.
    if (original?.kind === 'image' || original?.kind === 'video') {
      addSystemMessage(contact, 0, `saved:${original.kind}:${original.mine === 1 ? 'yours' : 'theirs'}`, data.eventId.slice(0, MAX_SAVED_ID_LENGTH));
    }
  } else if (data.action === 'ephemeral') {
    // Le contact a réglé (ou coupé) le minuteur des messages éphémères : il vaut pour les deux.
    const seconds = validEphemeralSetting(data.seconds);
    if (seconds !== null && isCount(data.at)) applyEphemeral(contact, seconds, data.at, 0);
  } else if (data.action === 'read-upto') {
    // Curseur de lecture arrivé par push (le lecteur a marqué lu depuis la notification).
    for (const id of markSentReadUpTo(contact, data.id)) deleteUpload(id, contact);
  } else if (data.action === 'viewed') {
    // Notre média à vue unique a été ouvert.
    if (getMessage(data.id, contact)?.mine === 1) markOnceOpened(data.id, contact);
  } else if (data.action === 'relay') {
    // Un fichier qui attend dans le relais (l'expéditeur ne nous joignait pas en direct).
    receiveRelayOffer(core, contact, data);
  } else if (data.action === 'relay-text') {
    // Un texte trop long pour un push, qui attend dans le relais.
    receiveRelayText(core, contact, data);
  } else if (data.action === 'accepted') {
    // Notre demande de pairing est acceptée : le contact passe d'« en attente » à actif.
    if (activateContact(contact)) {
      reshareProfile(core, contact);
      core.contactsChanged();
    }
  } else if (data.action === 'profile') {
    setContactProfileField(contact, 'name', typeof data.name === 'string' ? data.name.slice(0, MAX_PROFILE_NAME_LENGTH) : null);
    if (data.hasPhoto === false) {
      setContactProfileField(contact, 'photo_uri', null);
      deleteOldAvatars(contact, 0, null);
    }
  }
  acknowledge(core, contact, { eventId: data.eventId });
  core.notify();
}

// « écrit… » : sans nouvelle au bout de ce délai (connexion coupée…), l'indicateur s'éteint seul.
const TYPING_TTL_MS = 6000;

// « écrit… » et « enregistre un vocal… » s'excluent : le dernier état reçu remplace l'autre.
function receiveTyping(core: ChatCore, contact: string, state: unknown) {
  const active = state === 'start' ? core.typingUntil : state === 'recording' ? core.recordingUntil : null;
  core.typingUntil.delete(contact);
  core.recordingUntil.delete(contact);
  if (active) {
    active.set(contact, Date.now() + TYPING_TTL_MS);
    setTimeout(() => {
      if ((active.get(contact) ?? 0) > Date.now()) return;
      active.delete(contact);
      core.notify();
    }, TYPING_TTL_MS + 50);
  }
  core.notify();
}

// Rend l'identifiant du message (déjà reçu ou nouveau), null si le contenu n'est pas valable.
function receiveText(core: ChatCore, contact: string, data: Payload): string | null {
  if (typeof data.id !== 'string' || typeof data.text !== 'string') return null;
  // Il nous écrit de nouveau : s'il nous avait supprimé, il nous a rajouté.
  if (getPeerState(contact) === 'removed') setPeerState(contact, null);
  const foreground = AppState.currentState === 'active';
  const text = data.text.slice(0, MAX_TEXT_LENGTH);
  const now = Date.now();
  const isNew = addMessage({
    id: data.id,
    contact,
    mine: 0,
    text,
    status: foreground && core.isReading(contact) ? 'read-pending' : 'delivered',
    created_at: now,
    expires_at: expiryFor(now, validTtl(data.ttl)),
    reply_to: typeof data.reply_to === 'string' ? data.reply_to : null,
    forwarded: data.forwarded === true ? 1 : 0,
    conn_session: core.sessionFor(contact),
    // Un texte ne transporte que l'aperçu de son lien, préparé par l'expéditeur.
    meta: encodeMeta({ preview: sanitizeMeta(data.meta)?.preview }),
  });
  core.typingUntil.delete(contact);
  core.recordingUntil.delete(contact);
  acknowledge(core, contact, { id: data.id });
  flush(core, contact);
  const message = getMessage(data.id, contact);
  if (isNew && !foreground && message) notifyMessage(core, contact);
  core.notify();
  return data.id;
}

// --- Textes trop longs pour un push, déposés dans le relais par l'expéditeur ---

function receiveRelayText(core: ChatCore, contact: string, data: Payload) {
  if (!isRelayTextOffer(data)) return;
  // Déjà reçu (en direct, ou par un premier avis) : on confirme de nouveau et on libère le relais.
  if (getMessage(data.id, contact)) {
    acknowledge(core, contact, { id: data.id });
    deleteRelayText(data.relay);
    return;
  }
  const row = { file_id: data.relay, contact, message_id: data.id, key: data.key };
  addRelayText(row);
  core.track(fetchRelayText(core, row));
}

// Les textes pas encore récupérés (réseau coupé au premier essai) : relancé régulièrement, app ouverte.
export function resumeRelayTexts(core: ChatCore) {
  for (const row of getRelayTexts()) {
    if (core.names.has(row.contact)) core.track(fetchRelayText(core, row));
  }
}

async function fetchRelayText(core: ChatCore, row: RelayText) {
  if (core.relaying.has(row.message_id)) return;
  core.relaying.add(row.message_id);
  try {
    const result = await downloadRelayText(row.file_id, row.key);
    // Réseau coupé : on garde la ligne, ce sera repris plus tard.
    if (result === 'retry') return;
    const payload = result === 'expired' ? null : asPayload(result);
    // Le contenu doit être le texte annoncé, de ce contact, dans une version qu'on comprend.
    if (payload && isSupportedVersion(payload) && payload.type === 'message' && payload.id === row.message_id && !isBlocked(row.contact)) {
      receiveText(core, row.contact, payload);
    }
    deleteRelayIncoming(row.message_id, row.contact);
    deleteRelayText(row.file_id);
  } catch (e) {
    log.warn('texte du relais', e);
  } finally {
    core.relaying.delete(row.message_id);
  }
}

// Le contenu n'est accepté que par le ratchet : ici, seulement des messages de contrôle.
export function receive(core: ChatCore, contact: string, received: unknown) {
  const data = asPayload(received);
  if (!data) return;
  core.lastActivity = Date.now();
  if (data.type !== 'heartbeat') core.keepConnected(contact, AFTER_ACTIVITY_MS);
  if (data.type === 'ratchet') {
    const { type: _type, ...envelope } = data;
    receiveRatchet(core, contact, envelope);
  } else if (data.type === 'file-resume' && isValidFileId(data.id) && isCount(data.from)) {
    streamFile(core, contact, data.id, data.from).catch((e) => log.warn('envoi du fichier', e));
  } else if (data.type === 'file-ack' && isValidFileId(data.id) && isCount(data.next)) {
    // La barre de l'envoyeur suit ce que le receveur a vraiment écrit : les deux restent alignées.
    core.confirmedChunks.set(data.id, data.next);
    const size = getMessage(data.id, contact)?.file_size;
    if (size) setProgress(core, data.id, Math.min(1, (data.next * CHUNK_BYTES) / size));
  } else if (data.type === 'file-done' && isValidFileId(data.id)) {
    setStatus(data.id, contact, 'delivered');
    core.progress.delete(data.id);
    core.notify();
  } else if (data.type === 'file-refused' && isValidFileId(data.id)) {
    // Fichier refusé par l'autre (trop lourd, ou refusé à la main) : il ne repart plus.
    markRefused(data.id, contact);
    core.progress.delete(data.id);
    core.notify();
  } else if (data.type === 'event-ack' && typeof data.id === 'string') {
    removeOutboxEvent(data.id, contact);
  } else if ((data.type === 'ack' || data.type === 'read') && typeof data.id === 'string') {
    setStatus(data.id, contact, data.type === 'read' ? 'read' : 'delivered');
    deleteUpload(data.id, contact);
    core.notify();
  } else if (data.type === 'read-upto' && typeof data.id === 'string') {
    // Curseur de lecture : tous mes messages jusqu'à celui-là sont lus ; je confirme au lecteur.
    for (const id of markSentReadUpTo(contact, data.id)) deleteUpload(id, contact);
    core.links.get(contact)?.peer.send({ type: 'read-upto-ack', id: data.id });
    core.notify();
  } else if (data.type === 'read-upto-ack' && typeof data.id === 'string') {
    setSetting(`read_cursor_ack.${contact}`, data.id);
  } else if (data.type === 'typing') {
    receiveTyping(core, contact, data.state);
  } else if (data.type === 'token' && typeof data.token === 'string' && data.token.length <= 4096) {
    setContactToken(contact, data.token);
  } else if (data.type === 'repair') {
    // Hors du ratchet exprès : c'est lui qui est cassé. Le canal direct est chiffré par le secret du pairing.
    receiveRepair(core, contact, data);
  } else if (data.type === 'repair-ack') {
    receiveRepairAck(core, contact, data);
  }
}
