import { ComponentRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, FlatList, Image, Keyboard, Linking, PermissionsAndroid, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Reanimated, { KeyboardState, useAnimatedKeyboard, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { EASE } from '../../motion';
import { BlurTargetView } from 'expo-blur';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { haptics } from '../../haptics';
import * as Sharing from 'expo-sharing';
import { Ban, Bell, Copy, Download, Forward, Images, MapPin, Palette, Pencil, Pin, PinOff, Reply, Search, Send, Timer, Trash2, UserRound } from 'lucide-react-native';

import { deleteMessages, getContactProfile, getContactRows, getConversationSettings, getMutedKinds, getDraft, getMessagePosition, getMessages, getMessageTimeAt, getNewerMessageTime, getPeerState, getPinnedMessages, isBlocked, Message, setDraft as saveDraft } from '../../chat/database';
import { formatSize, MAX_FILE_BYTES } from '../../chat/files';
import { exportCopy, openMedia, retainOpenedMedia, saveToGallery, useMediaUri, videoThumbnail } from '../../chat/media';
import { ALBUM_MAX, albumAt, GroupPosition, groupPosition } from '../../chat/grouping';
import { chat, PickedFile } from '../../chat/manager';
import { MESSAGE_PAGE_SIZE } from '../../config';
import { showDialog } from '../../components/dialog';
import { ContactPickerSheet } from '../../components/ContactPickerSheet';
import { MediaPicker } from '../../components/MediaPicker';
import { Pear } from '../../components/Pear';
import { Screen, useNavigationBarHeight } from '../../components/ui';
import { bubblePalette, createStyles, motion, radius, spacing, useColors } from '../../theme';

import { ChatHeader } from './components/ChatHeader';
import { ChatSearch } from './components/ChatSearch';
import { ChatMenu, ChatMenuItem } from './components/ChatMenu';
import { BellIcon, PinIcon, TrashIcon } from '../../components/AnimatedIcons';
import { LocationSheet, ShareChoice } from './components/LocationSheet';
import { DraftPreviewCard } from './components/LinkPreview';
import { StickerSheet } from './components/StickerSheet';
import { useDraftPreview } from '../../chat/linkPreview';
import { log } from '../../log';
import { firstLink } from '../../chat/linkPreviewParse';
import { isSelf, SELF } from '../../chat/self';
import { EPHEMERAL_CHOICES } from '../../chat/ephemeral';
import { useEphemeralPull } from './hooks/useEphemeralPull';
import { PullPear, PullView } from '../../components/pull';
import { Composer } from './components/Composer';
import { AttachScrim } from './components/AttachMenu';
import { ComposerFade } from './components/ComposerFade';
import { browsable, MediaViewer, Viewing } from './components/MediaViewer';
import { Bubble, markMessagesShown } from './components/MessageBubble';
import { canFold, MessageSelection, metaRoomFor, selectionLayout } from './components/MessageSelection';
import { NewMessagesButton } from './components/NewMessagesButton';
import { PinnedBanner } from './components/PinnedBanner';
import { ReactionsSheet } from './components/ReactionsSheet';
import { ScheduleSheet, scheduleLabel } from './components/ScheduleSheet';
import { Toast } from './components/Toast';
import { TypingBubble } from './components/TypingBubble';
import { dayLabel, ephemeralLabel, nextVoice } from './format';
import { JUMP_PULSE_DELAY_MS, LIKE } from './constants';
import { useChatScroll } from './hooks/useChatScroll';
import { freshLocation } from '../../../modules/pear-native';
import { useKeyboardOpen } from './hooks/useKeyboardOpen';
import { useChatStyles } from './styles';
import { Action, Palettes, Rect, ViewRef } from './types';
import { dateLocale, t } from '../../i18n';

type Props = {
  contactKey: string;
  name: string;
  // Notre demande d'ajout n'est pas encore acceptée : on ne peut pas encore écrire.
  pending: boolean;
  onBack: () => void;
  onInfo: () => void;
  onCustomize: () => void;
  // Affichée sous la page pendant le geste de retour : elle ne doit pas marquer les messages comme lus.
  preview?: boolean;
  // Message à rejoindre à l'ouverture (résultat de la recherche de l'accueil).
  jump?: string;
  // Ouverte depuis le profil du contact pour une action précise.
  intent?: ChatIntent;
  onNotifications: () => void;
  onMedia: () => void;
  // L'appareil photo de Pear, dont la photo part directement à ce contact.
  onCamera: () => void;
};

export type ChatIntent = 'search' | 'location' | 'ephemeral';

export function ChatScreen({ contactKey, name, pending, onBack, onInfo, onCustomize, preview, jump, intent, onNotifications, onMedia, onCamera }: Props) {
  const styles = useStyles();
  const colors = useColors();
  // Le texte de la saisie vit dans le champ (non contrôlé, voir Composer) et ici dans une ref : taper une
  // lettre ne redessine plus la conversation. Seuls « il y a du texte » et le lien à prévisualiser sont un
  // état, mis à jour quand ils changent.
  const draftText = useRef<string>('');
  const [initialDraft] = useState(() => {
    draftText.current = getDraft(contactKey);
    return draftText.current;
  });
  const [draftShape, setDraftShape] = useState(() => shapeOf(initialDraft));
  // Change pour remonter le champ avec un autre texte (modifier un message).
  const [inputKey, setInputKey] = useState(0);
  const [inputText, setInputText] = useState(initialDraft);
  // Un vocal s'enregistre : le contact voit « enregistre un vocal… », renvoyé toutes les 3 secondes
  // (il s'éteint seul au bout de 6), puis un arrêt à la fin, en quittant ou à la mise en arrière-plan.
  const [recordingVoice, setRecordingVoice] = useState(false);
  useEffect(() => {
    if (!recordingVoice) return;
    chat.sendRecording(contactKey, true);
    const timer = setInterval(() => chat.sendRecording(contactKey, true), 3000);
    return () => {
      clearInterval(timer);
      chat.sendRecording(contactKey, false);
    };
  }, [recordingVoice, contactKey]);
  const [attachOpen, setAttachOpen] = useState(false);
  // 'once' : ouverte par la tuile « Une fois », vue unique déjà choisie.
  const [galleryOpen, setGalleryOpen] = useState<boolean | 'once'>(false);
  const [toast, setToast] = useState<{ text: string; token: number } | null>(null);
  const [forwarding, setForwarding] = useState<Message | null>(null);
  const [showingReactions, setShowingReactions] = useState<Message | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [searching, setSearching] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [stickersOpen, setStickersOpen] = useState(false);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const [selection, setSelection] = useState<{ message: Message; rect: Rect; origin: { y: number; height: number }; clip: { top: number; bottom: number }; position: GroupPosition; keepOriginal: boolean } | null>(null);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  // Le brouillon est gardé pour la liste des conversations (« Brouillon : … »), sauf pendant la modification
  // d'un message. Écrit en base 400 ms après la dernière frappe, pas à chaque lettre (une écriture SQLite
  // synchrone par touche ralentissait la saisie) ; tout de suite quand il est vidé, en quittant la
  // conversation ou l'app.
  const pendingDraft = useRef<{ contact: string; text: string } | null>(null);
  const flushDraft = useCallback(() => {
    const pending = pendingDraft.current;
    if (!pending) return;
    pendingDraft.current = null;
    saveDraft(pending.contact, pending.text);
  }, []);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // save : faux au début d'une modification (le texte du message n'est pas un brouillon).
  const takeDraft = (text: string, save = !editing) => {
    draftText.current = text;
    const next = shapeOf(text);
    setDraftShape((current) => (current.filled === next.filled && current.link === next.link ? current : next));
    if (!save) return;
    pendingDraft.current = { contact: contactKey, text };
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = text ? setTimeout(flushDraft, DRAFT_SAVE_MS) : null;
    if (!text) flushDraft();
  };
  // Le texte change sans la frappe (envoi, modification) : vidé dans le champ, ou champ remonté avec le texte.
  const replaceDraft = (text: string, save = !editing) => {
    if (text) {
      setInputText(text);
      setInputKey((key) => key + 1);
    } else input.current?.clear();
    takeDraft(text, save);
  };
  useEffect(
    () => () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
      flushDraft();
    },
    [contactKey, flushDraft],
  );
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => next !== 'active' && flushDraft());
    return () => subscription.remove();
  }, [flushDraft]);
  // Aperçu du lien en cours de saisie (lot 4.3) : pas pendant la modification d'un message.
  const draftPreview = useDraftPreview(editing ? null : draftShape.link, !draftShape.filled);
  const blurTarget = useRef<ViewRef>(null);
  const root = useRef<ViewRef>(null);
  const listArea = useRef<ViewRef>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  // Champ remonté avec le texte d'un message à modifier : le clavier revient dessus.
  useEffect(() => {
    if (inputKey > 0) input.current?.focus();
  }, [inputKey]);
  const list = useRef<FlatList<Message>>(null);
  const [pulsing, setPulsing] = useState<{ id: string; token: number } | null>(null);
  const keyboardOpen = useKeyboardOpen();
  // Le clavier, suivi image par image sur le fil de l'interface : la conversation et la saisie (avec la
  // carte de réponse) montent exactement avec lui, sans attendre les événements JS du clavier (avant,
  // KeyboardAvoidingView se recalculait en JS et la carte de réponse sautait pendant l'ouverture).
  const keyboard = useAnimatedKeyboard({ isStatusBarTranslucentAndroid: true, isNavigationBarTranslucentAndroid: true });
  // Pendant que le clavier bouge, la conversation et la saisie glissent d'un bloc (une transformation, sans
  // mise en page) ; une fois le clavier ouvert, la place est prise une seule fois en marge, dans la même image.
  // Une marge suivie image par image refaisait la mise en page de toute la liste à chaque image : le clavier
  // ramait en s'ouvrant. La barre de navigation est déjà sous la saisie (voir Composer) : le bloc ne monte
  // que de ce qui la dépasse.
  const navigationBar = useNavigationBarHeight();
  const keyboardPad = useAnimatedStyle(() => {
    const height = keyboard.height.get();
    const open = keyboard.state.get() === KeyboardState.OPEN;
    return { paddingBottom: open ? height : 0, transform: [{ translateY: open ? 0 : -Math.max(0, height - navigationBar) }] };
  });
  const version = useSyncExternalStore(chat.subscribe, chat.getVersion);
  // Pas de saisie si l'on ne peut pas écrire : demande pas encore acceptée, contact qui nous a supprimé
  // ou bloqué, ou contact que l'on a bloqué.
  const blockedByMe = isBlocked(contactKey);
  const peerState = getPeerState(contactKey);
  const notice = pending
    ? { title: t('demandes.enAttente'), text: t('demandes.enAttenteAide', { nom: name }) }
    : peerState === 'removed'
      ? { title: t('statut.supprimeTitre', { nom: name }), text: t('statut.supprimeTexte') }
      : peerState === 'blocked'
        ? { title: t('statut.bloqueTitre', { nom: name }), text: t('statut.bloqueTexte') }
        : null;

  // Relu seulement quand le moteur signale un changement, pas à chaque rafraîchissement de l'écran.
  // Pagination : 40 messages à l'ouverture, 40 de plus à chaque approche du haut.
  const [limit, setLimit] = useState(MESSAGE_PAGE_SIZE);
  // Saut vers un vieux message (épinglé, citation, recherche) : seule une fenêtre autour de lui est
  // chargée, jusqu'à cette date ; on la prolonge vers le bas en redescendant. null : les derniers messages.
  const [until, setUntil] = useState<number | null>(null);
  const messages = useMemo(() => getMessages(contactKey, limit, until), [contactKey, version, limit, until]);
  // Ouverture d'une conversation, dans le journal (sans contenu) : le temps du premier rendu et celui jusqu'à
  // la première image affichée, pour comprendre un gel signalé.
  const [openedAt] = useState(Date.now);
  // Les bulles sont dessinées une image après le reste : la page (en-tête, saisie) commence à glisser tout
  // de suite, au lieu d'attendre qu'elles soient toutes prêtes (le gel au toucher d'un contact).
  const [bubblesShown, setBubblesShown] = useState(!!preview);
  const shellTime = useRef(0);
  useLayoutEffect(() => {
    shellTime.current = Date.now() - openedAt;
    const frame = requestAnimationFrame(() => setBubblesShown(true));
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seulement à l'ouverture
  }, []);
  useLayoutEffect(() => {
    if (!bubblesShown || preview) return;
    const bubbles = Date.now() - openedAt;
    const count = messages.length;
    const frame = requestAnimationFrame(() =>
      log.info('conversation', `ouverte : page ${shellTime.current} ms, bulles ${bubbles} ms, affichée ${Date.now() - openedAt} ms (${count} messages)`),
    );
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seulement à l'ouverture
  }, [bubblesShown]);
  // Blocages pendant qu'une conversation est ouverte, dans le journal (sans contenu) : un minuteur qui
  // devrait battre toutes les 100 ms et arrive bien plus tard, c'est que l'app était occupée ailleurs (la
  // saisie et le clavier attendent alors). Au plus une ligne toutes les 10 s, avec le pire retard vu.
  useEffect(() => {
    let last = Date.now();
    let worst = 0;
    let loggedAt = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const late = now - last - STALL_TICK_MS;
      last = now;
      if (AppState.currentState !== 'active' || late < STALL_LOG_MS) return;
      worst = Math.max(worst, late);
      if (now - loggedAt < 10_000) return;
      loggedAt = now;
      log.info('conversation', `app occupée ${worst} ms`);
      worst = 0;
    }, STALL_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const loadOlder = () => {
    if (messages.length >= limit) setLimit((value) => value + MESSAGE_PAGE_SIZE);
  };
  const loadNewer = () => {
    if (until === null) return;
    const next = getNewerMessageTime(contactKey, until, MESSAGE_PAGE_SIZE);
    setLimit((value) => value + MESSAGE_PAGE_SIZE);
    setUntil(next);
  };
  const resetWindow = () => {
    setUntil(null);
    setLimit(MESSAGE_PAGE_SIZE);
  };
  // Un message à rejoindre qui n'était pas encore chargé : on charge jusqu'à lui, puis on y va.
  const [pendingJump, setPendingJump] = useState<string | null>(null);
  const pinnedMessages = useMemo(() => getPinnedMessages(contactKey), [contactKey, version]);
  const contactPhoto = useMemo(() => getContactProfile(contactKey).photo_uri, [contactKey, version]);
  // À l'ouverture, les messages déjà là ne font pas d'entrée ; seuls les suivants apparaissent en douceur.
  const openedWith = useRef<string | null>(null);
  // Les plus anciens chargés en remontant non plus : seuls les messages plus récents que le dernier
  // déjà affiché (envoyés ou reçus maintenant) font leur entrée.
  const newestShown = useRef(0);
  if (openedWith.current !== contactKey) {
    openedWith.current = contactKey;
    markMessagesShown(messages.map(({ id }) => id));
  } else if (until !== null) {
    // Fenêtre autour d'un vieux message : rien n'y fait d'entrée, pas même en redescendant.
    markMessagesShown(messages.map(({ id }) => id));
  } else {
    markMessagesShown(messages.filter(({ created_at }) => created_at <= newestShown.current).map(({ id }) => id));
  }
  newestShown.current = Math.max(newestShown.current, messages[0]?.created_at ?? 0);
  const scroll = useChatScroll(list, messages, preview, { active: until !== null, reset: resetWindow });

  // Date collante (lot 3.4) : pendant qu'on fait défiler, le jour des messages du haut de l'écran.
  // Effacée 800 ms après l'arrêt du défilement.
  const [stickyDay, setStickyDay] = useState('');
  const stickyOpacity = useSharedValue(0);
  const stickyStyle = useAnimatedStyle(() => ({ opacity: stickyOpacity.get() }));
  const stickyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showSticky = (visible: boolean) =>
    stickyOpacity.set(withTiming(visible ? 1 : 0, { duration: motion.small, easing: EASE }));
  const stickyProps = {
    onScrollBeginDrag: () => {
      if (stickyTimer.current) clearTimeout(stickyTimer.current);
      showSticky(true);
    },
    onMomentumScrollBegin: () => {
      if (stickyTimer.current) clearTimeout(stickyTimer.current);
    },
    onScrollEndDrag: () => hideStickyLater(),
    onMomentumScrollEnd: () => hideStickyLater(),
  };
  const hideStickyLater = () => {
    if (stickyTimer.current) clearTimeout(stickyTimer.current);
    stickyTimer.current = setTimeout(() => showSticky(false), STICKY_HIDE_MS);
  };
  useEffect(() => () => {
    if (stickyTimer.current) clearTimeout(stickyTimer.current);
  }, []);
  // Liste inversée : le message le plus haut à l'écran est celui de plus grand index.
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: { index?: number | null; item: Message }[] }) => {
    let top: Message | null = null;
    let topIndex = -1;
    for (const { index, item } of viewableItems) {
      if (index != null && index > topIndex) {
        topIndex = index;
        top = item;
      }
    }
    if (top) setStickyDay(dayLabel(top.created_at, Date.now(), dateLocale()));
  }).current;
  const settings = getConversationSettings(contactKey);
  // Le même objet tant que les couleurs ne changent pas : les bulles ne se redessinent pas pour rien.
  const hasWallpaper = settings.wallpaper_uri !== null;
  const palettes: Palettes = useMemo(
    () => ({
      mine: bubblePalette(settings.my_bubble ?? colors.bubbleMine),
      theirs: bubblePalette(settings.their_bubble ?? colors.bubbleTheirs),
      hasWallpaper,
    }),
    [settings.my_bubble, settings.their_bubble, hasWallpaper, colors],
  );
  // Le fond est chiffré sur le disque (lot 2.3) : affiché depuis sa copie déchiffrée.
  const wallpaper = useMediaUri(settings.wallpaper_uri, { scope: 'app' });

  // Les médias déchiffrés de la conversation sont effacés du cache quand on la quitte.
  useEffect(() => retainOpenedMedia(), []);

  // La conversation devient « ouverte » (connexion directe, messages lus) une fois la page arrivée :
  // ce travail ne se fait plus pendant son entrée, où il retenait la première image.
  useEffect(() => {
    if (preview) return;
    const timer = setTimeout(() => chat.setOpenConversation(contactKey), motion.screen);
    return () => {
      clearTimeout(timer);
      chat.setOpenConversation(null);
    };
  }, [contactKey, preview]);

  const closeSelection = useRef(() => setSelection(null)).current;

  // Messages éphémères (lot 4.7) : le geste bascule le mode, la pastille de l'en-tête règle la durée.
  const ephemeral = settings.ephemeral;
  const canWrite = !pending && !blockedByMe && peerState === null && !isSelf(contactKey);
  const pull = useEphemeralPull(
    () => canWrite && !preview && !keyboardOpen && scroll.isAtEdge() && !selection && !viewing,
    () => chat.toggleEphemeral(contactKey),
    !!ephemeral,
  );
  // La sélection d'un message s'ouvre (appui long) : le geste éphémère commencé sous le doigt s'arrête.
  useEffect(() => {
    if (selection) pull.cancel();
  }, [selection]);
  const chooseEphemeral = () =>
    showDialog(t('ephemere.titre'), t('ephemere.aide'), [
      ...EPHEMERAL_CHOICES.map((seconds) => ({ label: ephemeralLabel(seconds), onPress: () => chat.setEphemeral(contactKey, seconds) })),
      { label: t('ephemere.desactiver'), style: 'danger' as const, onPress: () => chat.setEphemeral(contactKey, 0) },
      { label: t('commun.annuler'), style: 'cancel' as const },
    ]);

  const selectMessage = (message: Message, measure: (done: (rect: Rect) => void) => void) => {
    haptics.action();
    const open = () =>
      measure((rect) =>
        root.current?.measureInWindow((_x, y, _width, height) =>
          listArea.current?.measureInWindow((_listX, listY, _listWidth, listHeight) =>
            {
              const position = groupPosition(messages, Math.max(0, messages.findIndex(({ id }) => id === message.id)));
              const clip = { top: listY, bottom: listY + listHeight };
              const origin = { y, height };
              const { tooLong } = selectionLayout(rect, origin, clip, actionsFor(message).length, metaRoomFor(position));
              // Un texte trop long se replie en montant ; un média trop haut reste à sa place sous son aperçu.
              setSelection({ message, rect, origin, clip, position, keepOriginal: tooLong && !canFold(message) });
            },
          ),
        ),
      );
    // Clavier ouvert : il reste ouvert, la sélection s'ouvre tout de suite au-dessus de lui (sans
    // attendre qu'il se ferme, ce qui faisait sauter la conversation).
    open();
  };

  const send = () => {
    const text = draftText.current.trim();
    if (!text) return;
    if (editing) {
      chat.edit(contactKey, editing.id, text);
      setEditing(null);
    } else {
      // L'aperçu part avec le message s'il est prêt ; sinon le lien part seul, sans attendre.
      const preview = draftPreview.current?.preview;
      chat.send(contactKey, text, replyingTo?.id ?? null, false, preview ? { preview } : null);
      setReplyingTo(null);
      scroll.followSent();
    }
    // Fin d'une modification : le brouillon vide est enregistré (comme avant).
    replaceDraft('', true);
    chat.sendTyping(contactKey, false);
  };

  const confirmDelete = (message: Message) => {
    const forMe = { label: t('chat.pourMoi'), style: 'danger' as const, onPress: () => chat.deleteForMe(contactKey, message.id) };
    const cancel = { label: t('commun.annuler'), style: 'cancel' as const };
    if (message.mine === 1) {
      showDialog(t('chat.supprimerQuestion'), undefined, [
        { label: t('chat.pourToutLeMonde'), style: 'danger', onPress: () => chat.deleteForEveryone(contactKey, message.id) },
        forMe,
        cancel,
      ]);
    } else {
      showDialog(t('chat.supprimerPourVous'), undefined, [{ ...forMe, label: t('commun.supprimer') }, cancel]);
    }
  };

  // Remonte jusqu'au message cité, puis le fait grossir un instant pour le repérer.
  // Proche : un défilement animé. Loin (ou pas chargé) : un saut direct, sans faire défiler toute la
  // conversation, sur une fenêtre chargée autour du message ; la pagination repart de là.
  const jumpTo = (id: string, instant = false) => {
    let index = messages.findIndex((message) => message.id === id);
    // Un média rangé dans un album : c'est la grille (dessinée par le plus récent) qu'on rejoint.
    const album = index >= 0 ? albumAt(messages, index) : null;
    if (album && !album.lead) {
      id = album.members[album.members.length - 1].id;
      index = messages.findIndex((message) => message.id === id);
    }
    if (index < 0) {
      const position = getMessagePosition(contactKey, id);
      if (position < 0) {
        showDialog(t('chat.tropAncien'), t('chat.tropAncienAide'));
        return;
      }
      // Le message se retrouve vers le haut de la fenêtre (quelques messages plus récents sous lui).
      setUntil(position <= JUMP_WINDOW_BELOW ? null : getMessageTimeAt(contactKey, position - JUMP_WINDOW_BELOW));
      setLimit(Math.min(position, JUMP_WINDOW_BELOW) + MESSAGE_PAGE_SIZE);
      setPendingJump(id);
      return;
    }
    const direct = instant || index > JUMP_ANIMATED_MAX;
    list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: !direct });
    setTimeout(() => setPulsing({ id, token: Date.now() }), direct ? JUMP_DIRECT_PULSE_MS : JUMP_PULSE_DELAY_MS);
  };

  // Déjà liké : le double appui ne retire pas le like (on le retire depuis le menu des réactions).
  useEffect(() => {
    if (!pendingJump || !messages.some(({ id }) => id === pendingJump)) return;
    setPendingJump(null);
    requestAnimationFrame(() => jumpTo(pendingJump, true));
  }, [pendingJump, messages]);

  // Ouverte depuis un résultat de recherche : on rejoint le message une fois la liste en place.
  const jumped = useRef(false);
  useEffect(() => {
    if (!jump || jumped.current || preview) return;
    jumped.current = true;
    const timer = setTimeout(() => jumpTo(jump), JUMP_PULSE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [jump, preview]);

  // Ouverte depuis le profil du contact : l'action demandée part une fois l'écran installé.
  const intended = useRef(false);
  useEffect(() => {
    if (!intent || intended.current || preview) return;
    intended.current = true;
    const timer = setTimeout(() => {
      if (intent === 'search') setSearching(true);
      else if (intent === 'location') shareLocation();
      else chooseEphemeral();
    }, JUMP_PULSE_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent, preview]);

  // Double appui : met le cœur, ou l'enlève s'il y est déjà.
  const likeMessage = (message: Message) => chat.react(contactKey, message.id, LIKE);

  // Le clavier s’ouvre à chaque fois. Un champ resté actif après la fermeture du clavier (geste retour)
  // ne rouvre pas le clavier sur un simple focus : on le retire puis on le redonne, après la fermeture
  // du menu du message (sinon le focus partait pendant que le menu se refermait).
  const focusComposer = () => {
    // Clavier déjà ouvert sur la saisie : rien à refaire (le fermer puis le rouvrir faisait sauter la
    // carte de réponse pendant son ouverture).
    if (Keyboard.isVisible() && input.current?.isFocused()) return;
    input.current?.blur();
    setTimeout(() => input.current?.focus(), 80);
  };

  const startReply = (message: Message) => {
    if (editing) replaceDraft('', true);
    setEditing(null);
    setReplyingTo(message);
    focusComposer();
  };

  const saveMedia = async (message: Message) => {
    try {
      await saveToGallery(message.file_uri ?? '', message.text);
      haptics.select();
      setToast({ text: t('chat.enregistreTelephone'), token: Date.now() });
      if (message.kind === 'image' || message.kind === 'video') chat.markSaved(contactKey, message.id, message.kind);
    } catch (e) {
      showDialog(t('commun.enregistrementImpossible'), String(e));
    }
  };

  const schedule = (time: number) => {
    const text = draftText.current.trim();
    if (!text) return;
    chat.schedule(contactKey, text, time, replyingTo?.id ?? null);
    setReplyingTo(null);
    replaceDraft('');
    chat.sendTyping(contactKey, false);
    setToast({ text: t('programme.programmeToast', { quand: scheduleLabel(time) }), token: Date.now() });
  };

  // Un message programmé n'est pas encore parti : l'envoyer tout de suite, le copier ou l'annuler.
  const scheduledActions = (message: Message): Action[] => [
    { label: t('programme.envoyerMaintenant'), icon: Send, onPress: () => chat.sendScheduledNow(contactKey, message.id) },
    { label: t('chat.copier'), icon: Copy, onPress: () => Clipboard.setStringAsync(message.text) },
    { label: t('programme.annuler'), icon: Trash2, animated: TrashIcon, danger: true, onPress: () => chat.deleteForMe(contactKey, message.id) },
  ];

  // Un média à vue unique ne se copie, ne se transfère, ne s'enregistre ni ne s'épingle.
  const onceActions = (message: Message): Action[] => [
    { label: t('chat.repondre'), icon: Reply, onPress: () => startReply(message) },
    { label: t('commun.supprimer'), icon: Trash2, animated: TrashIcon, danger: true, onPress: () => confirmDelete(message) },
  ];

  const actionsFor = (message: Message): Action[] => message.status === 'scheduled' ? scheduledActions(message) : message.view_once ? onceActions(message) : [
    { label: t('chat.repondre'), icon: Reply, onPress: () => startReply(message) },
    ...(message.kind === 'text'
      ? [{ label: t('chat.copier'), icon: Copy, onPress: () => Clipboard.setStringAsync(message.text) }]
      : []),
    ...(message.kind === 'text' && message.mine === 1
      ? [
          {
            label: t('chat.modifier'),
            icon: Pencil,
            onPress: () => {
              setReplyingTo(null);
              setEditing(message);
              replaceDraft(message.text, false);
              focusComposer();
            },
          },
        ]
      : []),
    ...((message.kind === 'image' || message.kind === 'video') && message.file_uri
      ? [{ label: t('commun.enregistrer'), icon: Download, onPress: () => saveMedia(message) }]
      : []),
    ...(message.kind !== 'text' && (!message.file_uri || message.status === 'offered' || message.status === 'receiving')
      ? []
      : [{ label: t('transfert.transferer'), icon: Forward, onPress: () => setForwarding(message) }]),
    message.pinned
      ? { label: t('chat.desepingler'), icon: PinOff, onPress: () => chat.pin(contactKey, message.id, false) }
      : { label: t('chat.epingler'), icon: Pin, animated: PinIcon, onPress: () => chat.pin(contactKey, message.id, true) },
    { label: t('commun.supprimer'), icon: Trash2, animated: TrashIcon, danger: true, onPress: () => confirmDelete(message) },
  ];

  const cancelComposerMode = () => {
    if (editing) replaceDraft('', true);
    setEditing(null);
    setReplyingTo(null);
  };

  const sendPicked = async (file: PickedFile) => {
    if (file.size > MAX_FILE_BYTES) {
      showDialog(t('chat.fichierTropLourd'), t('chat.limite', { taille: formatSize(MAX_FILE_BYTES) }));
      return false;
    }
    try {
      await chat.sendFile(contactKey, file);
      scroll.followSent();
      return true;
    } catch (e) {
      showDialog(t('chat.envoiImpossible'), String(e));
      return false;
    }
  };

  // Plusieurs photos ou vidéos choisies ensemble partent en album (lot 4.5), par paquets de 10.
  const sendFromGallery = async (files: PickedFile[]) => {
    setGalleryOpen(false);
    const isMedia = (file: PickedFile) => (file.kind === 'image' || file.kind === 'video') && !file.once;
    const grouped = files.filter(isMedia).length >= 2;
    let album = '';
    let inAlbum = 0;
    for (const file of files) {
      if (!grouped || !isMedia(file)) {
        await sendPicked(file);
        continue;
      }
      if (inAlbum % ALBUM_MAX === 0) album = chat.newAlbumId();
      inAlbum += 1;
      await sendPicked({ ...file, album });
    }
  };

  const pickDocument = async () => {
    setAttachOpen(false);
    const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    const asset = result.assets?.[0];
    if (result.canceled || !asset) return;
    await sendPicked({
      uri: asset.uri,
      name: asset.name,
      size: asset.size ?? 0,
      mime: asset.mimeType ?? null,
      kind: 'file',
    });
  };

  // Position en direct : la feuille de choix (durée ou « tant que l'app est ouverte »), puis l'autorisation
  // de position (approximative), puis le partage.
  const [locationOpen, setLocationOpen] = useState(false);
  const shareLocation = () => {
    setAttachOpen(false);
    setLocationOpen(true);
  };
  const startSharing = async ({ seconds, open, once }: ShareChoice) => {
    setLocationOpen(false);
    try {
      const granted = (await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION)) === PermissionsAndroid.RESULTS.GRANTED;
      if (!granted) {
        showDialog(t('position.refusee'), t('position.refuseeAide'), [
          { label: t('commun.ouvrirReglages'), onPress: () => Linking.openSettings() },
          { label: t('commun.annuler'), style: 'cancel' },
        ]);
        return;
      }
      // Sur un téléphone où rien n'a encore demandé la position, Android n'en a aucune en mémoire : on en
      // demande une fraîche avant de partager (elle devient la dernière position connue).
      await freshLocation();
      if (once ? chat.sendCurrentLocation(contactKey) : chat.startLocation(contactKey, seconds, open)) scroll.followSent();
      else showDialog(t('position.indisponible'), t('position.indisponibleAide'));
    } catch (e) {
      showDialog(t('position.indisponible'), String(e));
    }
  };
  // L'image et sa taille sont préparées dès le toucher, pendant la fenêtre du double appui : la
  // visionneuse s'ouvre sans attendre une fois l'appui simple confirmé.
  const prepared = useRef(new Map<string, Promise<{ poster: string; size: { width: number; height: number } }>>()).current;
  const prepareMedia = (message: Message) => {
    if (message.kind !== 'image' && message.kind !== 'video') return null;
    let media = prepared.get(message.id);
    if (!media) {
      const uri = message.file_uri ?? '';
      media = (async () => {
        const poster = message.kind === 'video' ? await videoThumbnail(message.id, uri) : await openMedia(uri, { mime: message.file_mime });
        return { poster, size: await Image.getSize(poster) };
      })();
      media.catch(() => prepared.delete(message.id));
      prepared.set(message.id, media);
    }
    return media;
  };

  // Un autre média de l'album, rejoint dans la visionneuse (préparé comme au toucher).
  const loadSibling = (message: Message) => {
    const media = prepareMedia(message);
    if (!media) return Promise.reject(new Error(t('chat.mediaIntrouvable')));
    return media.finally(() => prepared.delete(message.id));
  };

  const openFile = async (message: Message, rect: Rect) => {
    if (message.kind !== 'file') {
      // Une photo ou une vidéo s'ouvre dès l'appui, sans attendre : on la like avec un appui long (réactions).
      Keyboard.dismiss();
      // Vue unique : seul le destinataire l'ouvre, et une seule fois.
      if (message.view_once && (message.mine === 1 || message.view_once !== 1)) return;
      try {
        const media = await (prepareMedia(message) ?? Promise.reject(new Error(t('chat.mediaIntrouvable'))));
        // La copie déchiffrée peut être effacée (arrière-plan) : elle sera refaite à la prochaine ouverture.
        prepared.delete(message.id);
        // Elle compte comme vue dès qu'elle s'affiche ; le fichier part à la fermeture de la visionneuse.
        if (message.view_once) chat.openOnce(contactKey, message.id);
        // Plusieurs photos envoyées d'un coup (album) : on passe de l'une à l'autre en glissant.
        const index = messages.findIndex(({ id }) => id === message.id);
        const album = !message.view_once && index >= 0 ? albumAt(messages, index) : null;
        const items = album?.members.filter(browsable);
        setViewing({ message, rect, ...media, ...(items && items.length > 1 ? { items, load: loadSibling } : {}) });
      } catch (e) {
        showDialog(t('chat.ouvertureImpossible'), String(e));
      }
      return;
    }
    try {
      const copy = new File(await exportCopy(message.file_uri ?? '', message.text));
      const mimeType = message.file_mime ?? undefined;
      // Ouvre le fichier dans une app adaptée. Sans app pour ce format, on propose de le partager.
      if (await copy.canPreview({ mimeType })) await copy.preview({ title: message.text, mimeType });
      else await Sharing.shareAsync(copy.uri, { mimeType, dialogTitle: message.text });
    } catch (e) {
      showDialog(t('chat.ouvertureImpossible'), String(e));
    }
  };

  // Les actions passées aux bulles gardent la même identité d'un rendu à l'autre (elles appellent
  // toujours la version la plus récente) : une bulle dont le message n'a pas changé n'est pas redessinée.
  const latestActions = useRef({ openFile, prepareMedia, selectMessage, likeMessage, startReply, jumpTo });
  latestActions.current = { openFile, prepareMedia, selectMessage, likeMessage, startReply, jumpTo };
  const bubbleActions = useRef({
    onJump: (id: string) => latestActions.current.jumpTo(id),
    onOpenFile: (message: Message, rect: Rect) => void latestActions.current.openFile(message, rect),
    onPrepareFile: (message: Message) => latestActions.current.prepareMedia(message),
    onAcceptFile: (message: Message) => chat.acceptFile(message.contact, message.id),
    onRefuseFile: (message: Message) => chat.refuseFile(message.contact, message.id),
    onSelect: (message: Message, measure: (done: (rect: Rect) => void) => void) => latestActions.current.selectMessage(message, measure),
    onDoubleTap: (message: Message) => latestActions.current.likeMessage(message),
    onReply: (message: Message) => latestActions.current.startReply(message),
    onShowReactions: (message: Message) => setShowingReactions(message),
  }).current;

  // Le menu « 3 points » : toutes les actions de la conversation, les destructrices à part, en rouge.
  const blockedContact = isBlocked(contactKey);
  const mutedKinds = getMutedKinds(contactKey).length;
  const menuItems: ChatMenuItem[] = [
    { icon: UserRound, label: t('menu.voirProfil'), onPress: onInfo },
    { icon: Search, label: t('recherche.dansConversation'), onPress: () => setSearching(true) },
    { icon: Palette, label: t('chat.personnaliser'), onPress: onCustomize },
    { icon: Timer, label: t('contact.ephemeres'), value: ephemeral ? ephemeralLabel(ephemeral, true) : t('menu.non'), onPress: chooseEphemeral },
    { icon: Bell, animated: BellIcon, label: t('contact.notifications'), value: mutedKinds === 0 ? t('menu.toutes') : mutedKinds >= 5 ? t('menu.coupees') : t('menu.certaines'), onPress: onNotifications },
    { icon: MapPin, label: t('menu.partagerPosition'), onPress: shareLocation },
    { icon: Images, label: t('menu.medias'), onPress: onMedia },
    {
      icon: Trash2,
      animated: TrashIcon,
      label: t('menu.vider'),
      danger: true,
      separated: true,
      onPress: () =>
        showDialog(t('liste.supprimerQuestion'), t('liste.supprimerAide', { nom: name }), [
          {
            label: t('commun.supprimer'),
            style: 'danger',
            onPress: () => {
              deleteMessages(contactKey);
              chat.refresh();
            },
          },
          { label: t('commun.annuler'), style: 'cancel' },
        ]),
    },
    {
      icon: Ban,
      label: blockedContact ? t('statut.debloquerContact') : t('statut.bloquerContact'),
      danger: !blockedContact,
      onPress: () =>
        blockedContact
          ? chat.unblockContact(contactKey)
          : showDialog(t('statut.bloquerQuestion'), t('statut.bloquerAide'), [
              { label: t('demandes.bloquer'), style: 'danger', onPress: () => chat.blockContact(contactKey) },
              { label: t('commun.annuler'), style: 'cancel' },
            ]),
    },
  ];

  return (
    <Screen edgeToEdgeBottom>
      <View ref={root} collapsable={false} pointerEvents="none" style={StyleSheet.absoluteFill} />
      <BlurTargetView ref={blurTarget} style={styles.flex}>
        {wallpaper && <Image source={{ uri: wallpaper }} style={styles.wallpaper} resizeMode="cover" />}
        <ChatHeader contactKey={contactKey} name={name} onBack={onBack} onInfo={onInfo} onCustomize={onCustomize} onSearch={() => setSearching(true)} onMenu={() => setMenuOpen(true)} ephemeral={ephemeral} onEphemeral={chooseEphemeral} />
        {/* Coupe ce qui monte sous l'en-tête pendant que le clavier s'ouvre. */}
        <View style={styles.keyboardClip}>
        <Reanimated.View style={[styles.flex, keyboardPad]}>
          <View ref={listArea} collapsable={false} style={styles.flex}>
          {palettes.hasWallpaper && <ComposerFade />}
          <PinnedBanner messages={pinnedMessages} onJump={(id) => jumpTo(id)} />
          <PullView gesture={pull.gesture} offset={pull.offset} indicator={canWrite ? <PullPear
              offset={pull.offset}
              dir={-1}
              kind="ripening"
              hold={pull.holdProgress}
              threshold={pull.threshold}
              // Pas encore au bout : « Tire encore » ; au bout : « Reste au bout… » pendant que l'anneau se remplit ;
              // anneau plein : « Relâche pour activer ».
              label={(full, held) =>
                !full
                  ? t('ephemere.glisser')
                  : !held
                    ? t('ephemere.maintenir')
                    : ephemeral
                      ? t('ephemere.relacherCouper')
                      : t('ephemere.relacherActiver', { duree: ephemeralLabel(chat.getNextEphemeral(contactKey)) })
              }
            /> : null}>
          {!bubblesShown ? (
            <View style={styles.flex} />
          ) : messages.length === 0 ? (
            <View style={styles.empty}>
              <Pear height={56} color={colors.textMuted} state="resting" />
              <Text style={styles.emptyText}>{isSelf(contactKey) ? t('notes.vide') : t('chat.vide')}</Text>
            </View>
          ) : (
            <View style={styles.flex}>
            <FlatList
              ref={list}
              inverted
              style={styles.flex}
              data={messages}
              keyExtractor={(message) => message.id}
              onScrollToIndexFailed={({ index, averageItemLength }) => {
                // Le message n'est pas encore affiché : on s'en approche, puis on réessaie.
                list.current?.scrollToOffset({ offset: index * averageItemLength, animated: true });
                setTimeout(() => list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true }), JUMP_PULSE_DELAY_MS);
              }}
              renderItem={({ item, index }) => {
                const album = albumAt(messages, index);
                return (
                <Bubble
                  message={item}
                  album={album}
                  viewingId={viewing?.message.id}
                  position={groupPosition(messages, index)}
                  avatar={contactPhoto}
                  name={name}
                  palettes={palettes}
                  pulse={pulsing?.id === item.id ? pulsing.token : undefined}
                  hidden={!!selection && !selection.keepOriginal && (selection.message.id === item.id || !!album?.members.some(({ id }) => id === selection.message.id))}
                  mediaHidden={viewing?.message.id === item.id}
                  {...bubbleActions}
                  nextVoice={nextVoice(messages, index)}
                />
                );
              }}
              // Liste inversée : l'en-tête est en bas, juste sous le dernier message.
              ListHeaderComponent={
                <TypingBubble
                  typing={!preview && (chat.isTyping(contactKey) || chat.isRecordingVoice(contactKey))}
                  recording={!preview && chat.isRecordingVoice(contactKey)}
                  palette={palettes.theirs}
                  avatar={contactPhoto}
                />
              }
              onViewableItemsChanged={onViewableItemsChanged}
              contentContainerStyle={styles.list}
              keyboardShouldPersistTaps="handled"
              {...scroll.listProps}
              {...stickyProps}
              onEndReached={loadOlder}
              onEndReachedThreshold={0.6}
              // Fenêtre autour d'un vieux message : les plus récents se chargent en redescendant.
              onStartReached={until !== null ? loadNewer : undefined}
              onStartReachedThreshold={0.6}
              showsVerticalScrollIndicator
              // Seules les bulles proches de l'écran sont dessinées.
              // Un écran de bulles au premier rendu (l'ouverture gelait un peu) ; la suite vient par lots.
              initialNumToRender={10}
              maxToRenderPerBatch={10}
              windowSize={11}
            />
            {stickyDay !== '' && (
              <Reanimated.View pointerEvents="none" style={[styles.sticky, stickyStyle]}>
                <Text style={styles.stickyText}>{stickyDay}</Text>
              </Reanimated.View>
            )}
            </View>
          )}
          </PullView>
          <NewMessagesButton count={scroll.newCount} far={scroll.far} onPress={scroll.scrollToBottom} />
          {/* Menu des pièces jointes ouvert : un appui dans la conversation le referme seulement. */}
          {attachOpen && <AttachScrim onClose={() => setAttachOpen(false)} />}
          {toast && <Toast text={toast.text} token={toast.token} />}
          {scheduling && <ScheduleSheet onSchedule={schedule} onClose={() => setScheduling(false)} />}
          {showingReactions && (
            <ReactionsSheet
              message={messages.find(({ id }) => id === showingReactions.id) ?? showingReactions}
              name={name}
              avatar={contactPhoto}
              onClose={() => setShowingReactions(null)}
            />
          )}
          {forwarding && (
            <ContactPickerSheet
              title={t('transfert.titre')}
              contacts={[
                ...getContactRows()
                  .filter((row) => !isBlocked(row.public_key))
                  .map((row) => ({ publicKey: row.public_key, name: row.name, ...(row.state === 'pending' ? { pending: true } : {}) })),
                // Garder un message pour soi : il se transfère aussi vers ses notes.
                ...(isSelf(contactKey) ? [] : [{ publicKey: SELF, name: t('notes.titre') }]),
              ]}
              onClose={() => setForwarding(null)}
              onSend={(keys) => {
                chat
                  .forward(forwarding, keys)
                  .then(() => setToast({ text: keys.length > 1 ? t('transfert.envoyesN', { n: keys.length }) : t('transfert.envoye'), token: Date.now() }))
                  .catch((e) => showDialog(t('chat.envoiImpossible'), String(e)));
              }}
            />
          )}
          </View>
          {blockedByMe ? (
            <View style={styles.pendingBar}>
              <Text style={styles.pendingTitle}>{t('statut.vousAvezBloque')}</Text>
              <Pressable onPress={() => chat.unblockContact(contactKey)} style={({ pressed }) => [styles.unblock, pressed && styles.pressed]}>
                <Text style={styles.unblockLabel}>{t('reglages.debloquer')}</Text>
              </Pressable>
            </View>
          ) : notice ? (
            <View style={styles.pendingBar}>
              <Text style={styles.pendingTitle}>{notice.title}</Text>
              <Text style={styles.pendingText}>{notice.text}</Text>
            </View>
          ) : (
            <>
            {draftPreview.current && <DraftPreviewCard key={draftPreview.current.url} draft={draftPreview.current} onDismiss={draftPreview.dismiss} />}
            <Composer
              name={name}
              initialDraft={inputText}
              inputKey={inputKey}
              filled={draftShape.filled}
              onChangeDraft={(text) => {
                takeDraft(text);
                chat.sendTyping(contactKey, text.trim().length > 0);
              }}
              replyingTo={replyingTo}
              editing={editing}
              onCancelMode={cancelComposerMode}
              onJump={(id) => jumpTo(id)}
              onSend={send}
              onSchedule={() => draftShape.filled && setScheduling(true)}
              input={input}
              keyboard={keyboard}
              attachOpen={attachOpen}
              onToggleAttach={() => {
                // Le « + » ferme le clavier : le menu Joindre prend sa place au lieu de s'empiler dessus.
                if (!attachOpen) {
                  input.current?.blur();
                  Keyboard.dismiss();
                }
                setAttachOpen(!attachOpen);
              }}
              onCloseAttach={() => setAttachOpen(false)}
              onPhotos={() => {
                setAttachOpen(false);
                setGalleryOpen(true);
              }}
              onFile={pickDocument}
              onCamera={() => {
                setAttachOpen(false);
                onCamera();
              }}
              onOnce={
                isSelf(contactKey)
                  ? undefined
                  : () => {
                      setAttachOpen(false);
                      setGalleryOpen('once');
                    }
              }
              onSendRecent={(files) => {
                setAttachOpen(false);
                sendFromGallery(files);
              }}
              onLocation={isSelf(contactKey) ? undefined : shareLocation}
              onStickers={() => {
                setAttachOpen(false);
                setStickersOpen(true);
              }}
              onVoiceRecorded={(uri, seconds, wave) => {
                // Un vocal en réponse garde la citation, comme un texte.
                const replyTo = replyingTo?.id ?? null;
                setReplyingTo(null);
                return sendPicked({ uri, name: `vocal-${seconds}s.m4a`, size: 0, mime: 'audio/mp4', kind: 'audio', replyTo, ...(wave ? { meta: { wave } } : {}) });
              }}
              onVoiceTooShort={() => setToast({ text: t('chat.maintenirMicro'), token: Date.now() })}
              onRecordingChange={setRecordingVoice}
            />
            </>
          )}
        </Reanimated.View>
        </View>
      </BlurTargetView>
      {selection && (
        <MessageSelection
          message={selection.message}
          name={name}
          palettes={palettes}
          rect={selection.rect}
          origin={selection.origin}
          clip={selection.clip}
          position={selection.position}
          avatar={contactPhoto}
          blurTarget={blurTarget}
          actions={actionsFor(selection.message)}
          onReact={(emoji) => chat.react(contactKey, selection.message.id, emoji)}
          onClose={closeSelection}
        />
      )}
      {viewing && (
        <MediaViewer
          viewing={viewing}
          onClose={() => {
            // Vue unique : refermée, elle est effacée de ce téléphone.
            if (viewing.message.view_once) chat.closeOnce(contactKey, viewing.message.id);
            setViewing(null);
          }}
        />
      )}
      {stickersOpen && (
        <StickerSheet
          onClose={() => setStickersOpen(false)}
          // Envoyé comme une image : le fichier du sticker reste sur le téléphone (copié, jamais déplacé).
          onSend={(sticker) => sendPicked({ uri: sticker.uri, name: 'sticker.png', size: 0, mime: 'image/png', kind: 'image', keepSource: true, meta: { sticker: true } })}
        />
      )}
      {locationOpen && <LocationSheet name={name} onShare={startSharing} onClose={() => setLocationOpen(false)} />}
      {menuOpen && <ChatMenu items={menuItems} onClose={() => setMenuOpen(false)} />}
      {searching && <ChatSearch contactKey={contactKey} name={name} onClose={() => setSearching(false)} onPick={(id) => jumpTo(id)} />}
      {galleryOpen && <MediaPicker onPick={sendFromGallery} onClose={() => setGalleryOpen(false)} allowOnce={!isSelf(contactKey)} initialOnce={galleryOpen === 'once'} />}
    </Screen>
  );
}

// Détection des blocages (voir plus haut) : battement attendu, et retard à partir duquel il est noté.
const STALL_TICK_MS = 100;
const STALL_LOG_MS = 120;

// Ce que l'écran a besoin de savoir du brouillon : s'il a du texte, et son premier lien (aperçu).
function shapeOf(text: string): { filled: boolean; link: string | null } {
  return { filled: text.trim().length > 0, link: firstLink(text) };
}

// Le brouillon est écrit en base après ce délai sans frappe (voir pendingDraft).
const DRAFT_SAVE_MS = 400;
const STICKY_HIDE_MS = 800;
// Saut vers un message : au-delà de cette place, pas d'animation (trop de bulles à traverser).
const JUMP_ANIMATED_MAX = 30;
// Messages plus récents chargés sous le message rejoint, dans la fenêtre.
const JUMP_WINDOW_BELOW = 8;
// Après un saut direct, la mise en évidence suit presque aussitôt.
const JUMP_DIRECT_PULSE_MS = 120;

const useLocalStyles = createStyles((colors) => ({
  sticky: {
    position: 'absolute',
    top: spacing.sm,
    alignSelf: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    borderRadius: radius.full,
    backgroundColor: colors.background,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  stickyText: {
    fontSize: 13,
    fontWeight: '500',
    color: colors.textMuted,
  },
  pendingBar: {
    gap: 2,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    backgroundColor: colors.background,
  },
  pendingTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
    textAlign: 'center',
  },
  pendingText: {
    fontSize: 14,
    color: colors.textMuted,
    textAlign: 'center',
  },
  unblock: {
    alignSelf: 'center',
    marginTop: spacing.sm,
    paddingHorizontal: spacing.lg,
    height: 40,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    justifyContent: 'center',
  },
  unblockLabel: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.onAccent,
  },
  pressed: {
    opacity: 0.6,
  },
  wallpaper: {
    ...StyleSheet.absoluteFill,
    // S'arrête derrière la saisie (opaque) : collé au bord, l'arrondi des tailles laissait voir une ligne
    // du fond d'écran sous la barre de navigation.
    bottom: spacing.lg,
  },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
    padding: spacing.lg,
  },
  emptyText: {
    fontSize: 16,
    color: colors.textMuted,
    textAlign: 'center',
  },
  // L'espace entre les bulles vient de leur groupe (2 px dans un groupe, 10 px entre deux).
  list: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
}));

const useStyles = () => useChatStyles(useLocalStyles());
