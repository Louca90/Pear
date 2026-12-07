import notifee, { AndroidCategory, AndroidForegroundServiceType, AndroidImportance, AndroidStyle, AndroidVisibility } from '@notifee/react-native';
import { Directory, File, Paths } from 'expo-file-system';

import { log } from '../log';
import { NOTIFICATION_CHANNEL_ID, NOTIFICATION_SMALL_ICON } from '../config';
import { t } from '../i18n';

// Les notifications sont créées ici, après déchiffrement : ni Google ni Vercel n'en voient le contenu.

export type NotificationLine = { text: string; at: number; mine: boolean };

// La couverture floue d'une photo ou d'une vidéo reçue (lot 2.7) : une seule par conversation, dans le
// cache, jamais en clair. Elle est supprimée avec la notification.
const coverName = (contact: string) => `${contact.replace(/[^A-Za-z0-9]/g, '_')}.jpg`;

export function coverFile(contact: string): File {
  const directory = new Directory(Paths.cache, 'couvertures');
  if (!directory.exists) directory.create({ intermediates: true });
  return new File(directory, coverName(contact));
}

export function deleteCover(contact: string) {
  try {
    const file = new File(new Directory(Paths.cache, 'couvertures'), coverName(contact));
    if (file.exists) file.delete();
  } catch (e) {
    log.warn('couverture', e);
  }
}

// Efface les couvertures dont la notification n'est plus affichée (balayée, ou app tuée entre-temps).
async function pruneCovers() {
  const directory = new Directory(Paths.cache, 'couvertures');
  if (!directory.exists) return;
  const shown = new Set((await notifee.getDisplayedNotifications()).map((item) => (item.id ? coverName(item.id) : '')));
  for (const entry of directory.list()) if (entry instanceof File && !shown.has(entry.name)) entry.delete();
}

async function ensureChannel() {
  await notifee.createChannel({
    id: NOTIFICATION_CHANNEL_ID,
    name: t('notifications.canal'),
    importance: AndroidImportance.HIGH,
    visibility: AndroidVisibility.PRIVATE,
  });
}

// Une notification par conversation, au style « messagerie » d'Android : photo du contact, derniers
// messages, et deux actions (répondre sans ouvrir l'app, liker le dernier message reçu).
// Avec une couverture, le style « grande image » remplace le style messagerie : la phrase sous le nom, l'image floue dessous.
export async function showMessageNotification(contact: string, name: string, photoUri: string | null, lines: NotificationLine[], coverUri: string | null = null) {
  if (lines.length === 0) return;
  await ensureChannel();
  const sender = { name, ...(photoUri ? { icon: photoUri } : {}) };
  await notifee.displayNotification({
    id: contact,
    title: name,
    body: lines[lines.length - 1].text,
    data: { contact },
    android: {
      channelId: NOTIFICATION_CHANNEL_ID,
      // PRIVATE : le contenu reste caché tant que le téléphone est verrouillé.
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      ...(photoUri ? { largeIcon: photoUri, circularLargeIcon: true } : {}),
      pressAction: { id: 'default' },
      // Une réponse depuis la notification la remet à jour sans refaire sonner le téléphone.
      onlyAlertOnce: lines[lines.length - 1].mine,
      style: coverUri
        ? { type: AndroidStyle.BIGPICTURE, picture: coverUri }
        : {
            type: AndroidStyle.MESSAGING,
            person: { name: t('chat.vous') },
            messages: lines.map((line) => ({ text: line.text, timestamp: line.at, ...(line.mine ? {} : { person: sender }) })),
          },
      actions: [
        { title: t('notifications.repondre'), pressAction: { id: 'reply' }, input: { placeholder: t('chat.champMessage') } },
        { title: t('notifications.liker'), pressAction: { id: 'like' } },
      ],
    },
  });
  if (!coverUri) deleteCover(contact);
  pruneCovers().catch((e) => log.warn('couverture', e));
}

// « Pear X.Y est disponible » : un appui ouvre l'app, qui vérifie alors la mise à jour (et la signature).
export async function showUpdateNotification(version: string) {
  await ensureChannel();
  await notifee.displayNotification({
    id: 'update',
    title: t('maj.notifTitre', { version }),
    body: t('maj.notifTexte'),
    android: { channelId: NOTIFICATION_CHANNEL_ID, smallIcon: NOTIFICATION_SMALL_ICON, pressAction: { id: 'default' } },
  });
}

// « X veut se pairer avec toi » : un appui ouvre la page Demandes ; on peut aussi répondre directement.
export async function showPairNotification(contact: string, name: string) {
  await ensureChannel();
  await notifee.displayNotification({
    id: `pair:${contact}`,
    title: t('demandes.notificationTitre', { nom: name || t('demandes.quelquun') }),
    body: t('demandes.notificationTexte'),
    data: { requests: '1', key: contact },
    android: {
      channelId: NOTIFICATION_CHANNEL_ID,
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      pressAction: { id: 'default' },
      actions: [
        { title: t('demandes.accepter'), pressAction: { id: 'pair-accept' } },
        { title: t('demandes.refuser'), pressAction: { id: 'pair-decline' } },
        { title: t('demandes.bloquer'), pressAction: { id: 'pair-block' } },
      ],
    },
  });
}

export function clearPairNotification(contact: string) {
  notifee.cancelNotification(`pair:${contact}`).catch((e) => log.warn('notification', e));
}

// « X vous a supprimé » / « X vous a bloqué ».
export async function showStatusNotification(contact: string, name: string, state: 'removed' | 'blocked') {
  await ensureChannel();
  await notifee.displayNotification({
    id: `status:${contact}`,
    title: t(state === 'removed' ? 'statut.supprimeTitre' : 'statut.bloqueTitre', { nom: name }),
    body: t(state === 'removed' ? 'statut.supprimeTexte' : 'statut.bloqueTexte'),
    data: { contact },
    android: {
      channelId: NOTIFICATION_CHANNEL_ID,
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      pressAction: { id: 'default' },
    },
  });
}

// Un « j'aime » ou une autre réaction à un de mes messages. Une seule notification par conversation,
// que la suivante remplace ; un appui ouvre la conversation.
export async function showReactionNotification(contact: string, title: string, body: string) {
  await ensureChannel();
  await notifee.displayNotification({
    id: `like:${contact}`,
    title,
    body,
    data: { contact },
    android: {
      channelId: NOTIFICATION_CHANNEL_ID,
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      pressAction: { id: 'default' },
    },
  });
}

// L'app est ouverte : ses notifications n'ont plus lieu d'être (demandes, mise à jour…). Restent celles
// d'un travail en cours : fichier reçu, carte téléchargée, envoi qui se termine, appel. Restent aussi
// celles d'une conversation (message, réaction, appel manqué, statut) : elles ne s'effacent qu'en
// ouvrant cette conversation (clearMessageNotification).
export async function clearShownNotifications() {
  const keep = new Set([FILE_NOTIFICATION_ID, MAP_NOTIFICATION_ID, SEND_NOTIFICATION_ID]);
  const shown = await notifee.getDisplayedNotifications();
  const ids = shown
    .filter((item) => {
      const data = item.notification?.data;
      return typeof data?.contact !== 'string';
    })
    .map((item) => item.id)
    .filter((id): id is string => !!id && !keep.has(id) && !id.startsWith('call:'));
  if (ids.length > 0) await notifee.cancelDisplayedNotifications(ids);
  await pruneCovers();
}

export function clearMessageNotification(contact: string) {
  deleteCover(contact);
  notifee.cancelNotification(contact).catch((e) => log.warn('notification', e));
  // Avec le message, tout ce qui renvoie à cette conversation (j'aime, appel manqué).
  notifee
    .getDisplayedNotifications()
    .then((shown) => {
      const ids = shown.filter((item) => item.notification?.data?.contact === contact && item.id && !item.id.startsWith('call:')).map((item) => item.id as string);
      return ids.length > 0 ? notifee.cancelDisplayedNotifications(ids) : undefined;
    })
    .catch((e) => log.warn('notification', e));
}


// Réception d'un fichier, app en arrière-plan ou fermée : une notification de service de premier plan
// (sans elle Android coupe le processus en cours de transfert) avec une barre de progression.
// Une seule notification pour tous les fichiers en cours. Les mises à jour passent dans une file par
// fichier et portent un jeton : une mise à jour en retard n'est jamais affichée après la fin du fichier.
const FILE_NOTIFICATION_ID = 'file-transfer';
const PAUSED_NOTIFICATION_ID = 'file-paused';
const fileQueues = new Map<string, Promise<void>>();
const fileTokens = new Map<string, number>();
const activeFiles = new Set<string>();

// À appeler une fois, dans index.ts : Notifee exige une tâche pour tout service de premier plan.
// Elle ne se termine jamais d'elle-même, c'est stopForegroundService qui l'arrête.
export function registerFileService() {
  notifee.registerForegroundService(() => new Promise<void>(() => {}));
}

function enqueue(id: string, task: () => Promise<void>) {
  const next = (fileQueues.get(id) ?? Promise.resolve()).then(task).catch((e) => log.warn('notification', e));
  fileQueues.set(id, next);
  next.then(() => {
    if (fileQueues.get(id) === next) fileQueues.delete(id);
  });
}

export function showFileProgress(id: string, name: string, progress: number) {
  const token = fileTokens.get(id) ?? 0;
  activeFiles.add(id);
  enqueue(id, async () => {
    if ((fileTokens.get(id) ?? 0) !== token) return;
    await ensureChannel();
    await notifee.cancelNotification(PAUSED_NOTIFICATION_ID);
    await notifee.displayNotification({
      id: FILE_NOTIFICATION_ID,
      title: t('notifications.reception', { nom: name }),
      android: {
        channelId: NOTIFICATION_CHANNEL_ID,
        smallIcon: NOTIFICATION_SMALL_ICON,
        onlyAlertOnce: true,
        ongoing: true,
        asForegroundService: true,
        foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_DATA_SYNC],
        progress: { max: 100, current: Math.round(progress * 100) },
      },
    });
  });
}

// Fichier fini, refusé ou abandonné : plus aucune mise à jour pour lui ; le service s'arrête avec le dernier.
export function clearFileProgress(id: string) {
  if (!activeFiles.has(id) && !fileQueues.has(id)) return;
  fileTokens.set(id, (fileTokens.get(id) ?? 0) + 1);
  activeFiles.delete(id);
  enqueue(id, async () => {
    if (activeFiles.size > 0) return;
    // Un appel en cours garde le service (une seule notification de service pour Notifee).
    if (callService) {
      await notifee.cancelNotification(FILE_NOTIFICATION_ID);
      return;
    }
    if (!mapService && !sendService) await notifee.stopForegroundService();
    await notifee.cancelNotification(FILE_NOTIFICATION_ID);
  });
}

// Téléchargement de la carte. Une notification de service de premier plan, sans quoi Android coupe le
// téléchargement quand on quitte l'app.
const MAP_NOTIFICATION_ID = 'map-download';
let mapService = false;

export async function showMapDownload(progress: number) {
  await ensureChannel();
  mapService = true;
  await notifee.displayNotification({
    id: MAP_NOTIFICATION_ID,
    title: t('carte.notifTelechargement'),
    android: {
      channelId: NOTIFICATION_CHANNEL_ID,
      smallIcon: NOTIFICATION_SMALL_ICON,
      onlyAlertOnce: true,
      ongoing: true,
      asForegroundService: activeFiles.size === 0 && !callService && !sendService,
      foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_DATA_SYNC],
      progress: { max: 100, current: Math.round(progress * 100) },
      pressAction: { id: 'default' },
    },
  });
}

export async function clearMapDownload() {
  if (!mapService) return;
  mapService = false;
  if (activeFiles.size === 0 && !callService && !sendService) await notifee.stopForegroundService();
  await notifee.cancelNotification(MAP_NOTIFICATION_ID);
}

// Connexion coupée en plein transfert : « Réception en pause, ouvre Pear ».
export function showFilePaused() {
  if (activeFiles.size === 0) return;
  [...activeFiles].forEach(clearFileProgress);
  enqueue(PAUSED_NOTIFICATION_ID, async () => {
    await ensureChannel();
    await notifee.displayNotification({
      id: PAUSED_NOTIFICATION_ID,
      title: t('notifications.receptionPause'),
      android: { channelId: NOTIFICATION_CHANNEL_ID, smallIcon: NOTIFICATION_SMALL_ICON, pressAction: { id: 'default' } },
    });
  });
}

// --- Appels (vague 5) ---
// Canal à part, sans son : la sonnerie est celle du téléphone (module natif), qui respecte le mode
// silencieux et s'arrête dès qu'on répond.

const CALL_CHANNEL_ID = 'appels';
const MISSED_CHANNEL_ID = NOTIFICATION_CHANNEL_ID;
const callId = (contact: string) => `call:${contact}`;
let callService = false;

async function ensureCallChannel() {
  await notifee.createChannel({
    id: CALL_CHANNEL_ID,
    name: t('appel.canal'),
    importance: AndroidImportance.HIGH,
    visibility: AndroidVisibility.PRIVATE,
    vibration: false,
  });
}

// Appel reçu : notification plein écran (téléphone verrouillé, elle ouvre l'écran de l'appel), avec
// Répondre (ouvre Pear) et Refuser (sans ouvrir).
export async function showIncomingCall(contact: string, name: string, photoUri: string | null, video: boolean) {
  await ensureCallChannel();
  await notifee.displayNotification({
    id: callId(contact),
    title: name,
    body: t(video ? 'appel.entrantVideo' : 'appel.entrantAudio'),
    data: { call: contact },
    android: {
      channelId: CALL_CHANNEL_ID,
      category: AndroidCategory.CALL,
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      ...(photoUri ? { largeIcon: photoUri, circularLargeIcon: true } : {}),
      ongoing: true,
      autoCancel: false,
      timeoutAfter: 60 * 1000,
      pressAction: { id: 'default', launchActivity: 'default' },
      fullScreenAction: { id: 'default', launchActivity: 'default' },
      actions: [
        { title: t('appel.refuser'), pressAction: { id: 'call-decline' } },
        { title: t('appel.repondre'), pressAction: { id: 'call-accept', launchActivity: 'default' } },
      ],
    },
  });
}

// Appel en cours : service de premier plan (micro, et caméra en vidéo), sans quoi Android coupe le
// micro dès que Pear passe en arrière-plan. Un appui ramène à l'appel ; « Raccrocher » y met fin.
// startedAt null : l'appel est lancé, l'autre n'a pas encore répondu (pas de chronomètre).
export async function showOngoingCall(contact: string, name: string, video: boolean, startedAt: number | null) {
  await ensureCallChannel();
  callService = true;
  await notifee.displayNotification({
    id: callId(contact),
    title: name,
    body: startedAt ? t(video ? 'appel.enCoursVideo' : 'appel.enCoursAudio') : t('appel.appel'),
    data: { call: contact },
    android: {
      channelId: CALL_CHANNEL_ID,
      category: AndroidCategory.CALL,
      smallIcon: NOTIFICATION_SMALL_ICON,
      ongoing: true,
      onlyAlertOnce: true,
      autoCancel: false,
      asForegroundService: true,
      foregroundServiceTypes: [
        AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_MICROPHONE,
        ...(video ? [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_CAMERA] : []),
      ],
      ...(startedAt ? { showChronometer: true, timestamp: startedAt } : {}),
      pressAction: { id: 'default', launchActivity: 'default' },
      actions: [{ title: t('appel.raccrocher'), pressAction: { id: 'call-end' } }],
    },
  });
}

export async function clearCallNotification(contact: string) {
  if (callService) {
    callService = false;
    if (activeFiles.size === 0 && !mapService && !sendService) await notifee.stopForegroundService();
  }
  await notifee.cancelNotification(callId(contact));
}

export async function showMissedCall(contact: string, name: string, video: boolean) {
  await ensureChannel();
  await notifee.displayNotification({
    id: `missed:${contact}`,
    title: t('appel.manqueTitre'),
    body: t(video ? 'appel.manqueVideo' : 'appel.manqueAudio', { nom: name }),
    data: { contact },
    android: {
      channelId: MISSED_CHANNEL_ID,
      category: AndroidCategory.MESSAGE,
      visibility: AndroidVisibility.PRIVATE,
      smallIcon: NOTIFICATION_SMALL_ICON,
      pressAction: { id: 'default' },
    },
  });
}

// Un message (ou son accusé) n'était pas encore parti quand on a quitté l'app. Sans service de
// premier plan, Android gèle l'app quelques secondes après (et, depuis Android 15, lui coupe le réseau) :
// le message restait bloqué jusqu'à la prochaine ouverture. Le service la garde éveillée le temps de
// finir l'envoi, au plus une minute ; Android n'affiche sa notification qu'au bout de quelques secondes,
// on ne la voit donc que si l'envoi traîne. Canal discret : ni son ni vibration.
const SEND_CHANNEL_ID = 'envoi';
const SEND_NOTIFICATION_ID = 'sending';
let sendService = false;

// Rend true si le service tourne (le nôtre ou un autre déjà en cours : fichier, carte, appel).
export async function startSendingService(name: string): Promise<boolean> {
  if (sendService) return true;
  sendService = true;
  // Un autre service tient déjà l'app éveillée : rien à afficher de plus.
  if (activeFiles.size > 0 || mapService || callService) return true;
  try {
    await notifee.createChannel({ id: SEND_CHANNEL_ID, name: t('notifications.canalEnvoi'), importance: AndroidImportance.LOW, vibration: false });
    await notifee.displayNotification({
      id: SEND_NOTIFICATION_ID,
      title: t('notifications.envoiEnCours', { nom: name }),
      android: {
        channelId: SEND_CHANNEL_ID,
        smallIcon: NOTIFICATION_SMALL_ICON,
        ongoing: true,
        onlyAlertOnce: true,
        asForegroundService: true,
        foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_DATA_SYNC],
        progress: { indeterminate: true },
        pressAction: { id: 'default' },
      },
    });
    return true;
  } catch (e) {
    // Android peut refuser (app déjà trop longtemps en arrière-plan) : on envoie quand même, sans garantie.
    sendService = false;
    log.warn('service d\'envoi', e);
    return false;
  }
}

export async function stopSendingService() {
  if (!sendService) return;
  sendService = false;
  try {
    if (activeFiles.size === 0 && !mapService && !callService) await notifee.stopForegroundService();
    await notifee.cancelNotification(SEND_NOTIFICATION_ID);
  } catch (e) {
    log.warn('service d\'envoi', e);
  }
}
