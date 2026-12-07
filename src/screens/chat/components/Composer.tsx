import { ComponentRef, RefObject, useEffect, useMemo, useState } from 'react';
import { findNodeHandle, Pressable, StyleSheet, TextInput, View } from 'react-native';
import Reanimated, { KeyboardState, useAnimatedStyle, useSharedValue, withDelay, withTiming, type AnimatedKeyboardInfo } from 'react-native-reanimated';
import { EASE } from '../../../motion';
import { setIncognitoKeyboard } from '../../../../modules/pear-native';
import { Check, Smile } from 'lucide-react-native';

import { Message } from '../../../chat/database';
import { MAX_TEXT_LENGTH } from '../../../chat/manager';
import { IconButton, useNavigationBarHeight } from '../../../components/ui';
import { MicIcon, SendIcon } from '../../../components/AnimatedIcons';
import { createStyles, radius, spacing, useColors } from '../../../theme';

import { useVoiceRecorder } from '../hooks/useVoiceRecorder';
import { useChatStyles } from '../styles';
import { ComposerModeCard } from './ComposerModeCard';
import { RecordingRow } from './RecordingRow';
import { AttachButton, AttachSheet } from './AttachMenu';
import { PickedFile } from '../../../chat/manager';
import { useBackInterceptor } from '../../../navigation/backInterceptors';
import { t } from '../../../i18n';

type Props = {
  name: string;
  // La saisie n'est pas contrôlée : le champ garde son texte, chaque lettre ne repasse pas par le JS (un champ
  // contrôlé faisait ramer le clavier Samsung, et l'effacement en restant appuyé). initialDraft : le texte
  // au montage du champ ; inputKey change pour y mettre un autre texte (modifier un message). filled : il y a
  // du texte (Envoyer à la place du micro).
  initialDraft: string;
  inputKey: number;
  filled: boolean;
  onChangeDraft: (text: string) => void;
  replyingTo: Message | null;
  editing: Message | null;
  onCancelMode: () => void;
  onJump: (id: string) => void;
  onSend: () => void;
  // Appui long sur Envoyer : programmer le message.
  onSchedule: () => void;
  input: RefObject<ComponentRef<typeof TextInput> | null>;
  // Le clavier, suivi sur le fil de l'interface (useAnimatedKeyboard).
  keyboard: AnimatedKeyboardInfo;
  // Pièces jointes : le « + » ouvre le menu Joindre au-dessus de la saisie.
  attachOpen: boolean;
  onToggleAttach: () => void;
  onCloseAttach: () => void;
  onPhotos: () => void;
  onFile: () => void;
  onLocation?: () => void;
  onStickers?: () => void;
  onCamera?: () => void;
  onOnce?: () => void;
  // Photos récentes choisies dans le menu Joindre.
  onSendRecent: (files: PickedFile[]) => void;
  onVoiceRecorded: (uri: string, seconds: number, wave?: string) => Promise<boolean | void> | void;
  onVoiceTooShort: () => void;
  // Le micro enregistre (ou est en pause) : le contact voit « enregistre un vocal… ».
  onRecordingChange?: (recording: boolean) => void;
};

// La barre du bas : réponse ou modification en cours, pièce jointe, saisie, envoi et vocal.
export function Composer({
  name,
  initialDraft,
  inputKey,
  filled,
  onChangeDraft,
  replyingTo,
  editing,
  onCancelMode,
  onJump,
  onSend,
  onSchedule,
  input,
  keyboard,
  attachOpen,
  onToggleAttach,
  onCloseAttach,
  onPhotos,
  onFile,
  onLocation,
  onStickers,
  onCamera,
  onOnce,
  onSendRecent,
  onVoiceRecorded,
  onVoiceTooShort,
  onRecordingChange,
}: Props) {
  const styles = useStyles();
  const colors = useColors();
  const bottom = useNavigationBarHeight();
  const voice = useVoiceRecorder(onVoiceRecorded, onVoiceTooShort);
  // Les icônes jouent leur geste : l'avion part à chaque envoi, les ondes s'allument quand le micro est tenu.
  const [sent, setSent] = useState(0);
  const [holds, setHolds] = useState(0);
  useEffect(() => {
    if (voice.phase === 'recording') setHolds((count) => count + 1);
  }, [voice.phase]);
  const recordingVoice = voice.phase === 'recording' || voice.phase === 'paused';
  useEffect(() => {
    onRecordingChange?.(recordingVoice);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seul le passage enregistre/n'enregistre plus compte
  }, [recordingVoice]);
  useBackInterceptor(attachOpen, onCloseAttach);
  // Le micro grossit à peine quand on le touche.
  const { scale } = voice;
  const micStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }));
  // Le champ « Message » s'efface et se resserre à gauche pendant le vocal, puis revient (180 ms après le micro).
  const field = useSharedValue(1);
  useEffect(() => {
    field.set(voice.phase === 'idle' ? withDelay(180, withTiming(1, { duration: 240, easing: EASE })) : withTiming(0, { duration: 200, easing: EASE }));
  }, [voice.phase, field]);
  const fieldStyle = useAnimatedStyle(() => ({ opacity: field.get(), transform: [{ scaleX: 0.92 + 0.08 * field.get() }], transformOrigin: 'left center' }));

  // Sous la saisie : la place de la barre de navigation. Clavier ouvert, la conversation a pris sa hauteur en
  // marge (ChatScreen) : il ne reste que ce que le clavier ne couvre pas. Pendant qu'il bouge, la marge ne change
  // pas (pas de mise en page à chaque image) : c'est le bloc entier qui glisse.
  const bottomPad = useAnimatedStyle(() => ({
    paddingBottom: spacing.sm + (keyboard.state.get() === KeyboardState.OPEN ? Math.max(0, bottom - keyboard.height.get()) : bottom),
  }));

  // Hauteur du champ, lue sur Android à chaque changement de son contenu (retour à la ligne, envoi). La
  // saisie n'étant pas contrôlée, le vider (envoi) ne refaisait pas la mise en page : le champ restait à
  // sa grande taille. Une hauteur explicite la refait à chaque fois.
  const [inputHeight, setInputHeight] = useState<number | null>(null);
  // Le fond du champ se replie en douceur quand il rapetisse (envoi d'un long message) ; quand il grandit,
  // le fond du champ lui-même suit tout de suite.
  const fold = useSharedValue(0);
  const foldStyle = useAnimatedStyle(() => ({ height: fold.get() }));

  const mode = useMemo(
    () => (editing ? { kind: 'edit' as const, message: editing } : replyingTo ? { kind: 'reply' as const, message: replyingTo } : null),
    [editing, replyingTo],
  );

  return (
    <View style={styles.composerArea}>
      {/* Comble l'espace qui peut rester entre la saisie et le clavier (ou le bas de l'écran) : le fond d'écran n'y transparaît plus. */}
      <View pointerEvents="none" style={styles.composerUnderlay} />
      {attachOpen && <AttachSheet onPhotos={onPhotos} onFile={onFile} onLocation={onLocation} onStickers={onStickers} onCamera={onCamera} onOnce={onOnce} onSendRecent={onSendRecent} />}
      <ComposerModeCard mode={mode} name={name} onCancel={onCancelMode} onJump={onJump} />
      <Reanimated.View style={[styles.composer, bottomPad]}>
        {/* Le champ reste en place sous la barre du vocal : il s'efface (planche « Vocal ») au lieu de disparaître d'un coup. */}
        {(
          <Reanimated.View style={[styles.field, fieldStyle]} pointerEvents={voice.phase === 'idle' ? 'auto' : 'none'}>
            <AttachButton open={attachOpen} onToggle={onToggleAttach} />
            <View
              style={styles.inputBox}
              onLayout={({ nativeEvent: { layout } }) => {
                const previous = fold.get();
                fold.set(previous > layout.height ? withTiming(layout.height, { duration: 220, easing: EASE }) : layout.height);
              }}
            >
            <Reanimated.View pointerEvents="none" style={[styles.inputFold, foldStyle]} />
            <TextInput
              key={inputKey}
              ref={input}
              onLayout={() => {
                const tag = findNodeHandle(input.current);
                if (tag) setIncognitoKeyboard(tag).catch(() => {});
              }}
              style={[styles.input, inputHeight !== null && { height: inputHeight }]}
              onContentSizeChange={({ nativeEvent: { contentSize } }) => setInputHeight(Math.min(INPUT_MAX_HEIGHT, Math.ceil(contentSize.height)))}
              defaultValue={initialDraft}
              onChangeText={onChangeDraft}
              placeholder={t('chat.champMessage')}
              placeholderTextColor={colors.textMuted}
              maxLength={MAX_TEXT_LENGTH}
              multiline
            />
            {onStickers && (
              <IconButton onPress={onStickers} label={t('stickers.titre')} hitSlop={4} style={styles.emoji}>
                <Smile size={20} color={colors.textMuted} strokeWidth={1.75} />
              </IconButton>
            )}
            </View>
          </Reanimated.View>
        )}
        {voice.phase !== 'idle' ? (
          <>
            <View style={styles.attachSpace} />
            <View style={styles.voiceLayer}>
              <RecordingRow voice={voice} />
            </View>
          </>
        ) : (filled || editing) ? (
          <IconButton
            onPress={() => {
              setSent((count) => count + 1);
              onSend();
            }}
            onLongPress={editing ? undefined : onSchedule}
            disabled={!filled}
            label={editing ? t('commun.enregistrer') : t('chat.envoyer')}
            hitSlop={0}
            style={[styles.send, !filled && styles.sendDisabled]}
          >
            {editing ? <Check size={20} color={colors.onSignature} strokeWidth={2} /> : <SendIcon size={20} color={colors.onSignature} strokeWidth={2} play={sent} />}
          </IconButton>
        ) : (
          <Pressable onPress={voice.start} onPressIn={voice.pressIn} onPressOut={voice.pressOut}>
          <Reanimated.View
            accessibilityRole="button"
            accessibilityLabel={t('chat.enregistrerVocal')}
            style={[styles.send, micStyle]}
          >
            <Reanimated.View style={styles.micLayer}>
              <MicIcon size={20} color={colors.onSignature} strokeWidth={2} play={holds} />
            </Reanimated.View>
            {/* Le message vient de partir : l'avion s'envole par-dessus le micro qui a repris sa place. */}
            {sent > 0 && (
              <View key={sent} pointerEvents="none" style={styles.micLayer}>
                <SendIcon size={20} color={colors.onSignature} strokeWidth={2} away autoPlay />
              </View>
            )}
          </Reanimated.View>
          </Pressable>
        )}
        {/* Menu ouvert : un appui sur le bouton d'envoi ou le micro referme seulement le menu. */}
        {attachOpen && <Pressable onPress={onCloseAttach} accessibilityLabel={t('commun.fermer')} style={styles.sendCover} />}
      </Reanimated.View>
    </View>
  );
}

// Au-delà, le champ défile.
const INPUT_MAX_HEIGHT = 120;

const useLocalStyles = createStyles((colors) => ({
  composerArea: {
    backgroundColor: colors.background,
  },
  composerUnderlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: '100%',
    height: 400,
    backgroundColor: colors.background,
  },
  composerMode: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    backgroundColor: colors.background,
  },
  composerModeTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
  },
  composerModeText: {
    fontSize: 13,
    color: colors.textMuted,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    backgroundColor: colors.background,
  },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  attachSpace: {
    width: 44,
    height: 44,
  },
  // La barre du vocal se pose sur toute la ligne de saisie (52 de haut, centrée sur les 44 du champ).
  voiceLayer: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    top: spacing.sm - 4,
    height: 52,
    flexDirection: 'row',
  },
  sendCover: {
    position: 'absolute',
    right: spacing.md,
    top: spacing.sm,
    width: 44,
    bottom: 0,
  },
  // Le champ et son bouton émojis, dans une même pilule.
  inputBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-end',
    minHeight: 44,
    borderRadius: 22,
    backgroundColor: colors.surface,
    paddingLeft: spacing.md,
    paddingRight: 4,
  },
  inputFold: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 22,
    backgroundColor: colors.surface,
  },
  input: {
    flex: 1,
    maxHeight: INPUT_MAX_HEIGHT,
    paddingVertical: 11,
    fontSize: 16,
    color: colors.text,
  },
  emoji: {
    width: 36,
    height: 36,
    marginBottom: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceLockHint: {
    position: 'absolute',
    right: spacing.md,
    bottom: '100%',
    marginBottom: spacing.sm,
    width: 44,
    paddingVertical: spacing.sm,
    borderRadius: radius.full,
    backgroundColor: colors.elevated,
    boxShadow: `0px 4px 16px ${colors.shadow}`,
    alignItems: 'center',
    gap: 2,
  },
  send: {
    width: 44,
    height: 44,
    borderRadius: radius.full,
    backgroundColor: colors.signature,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendDisabled: {
    backgroundColor: colors.disabled,
  },
  micLayer: {
    ...StyleSheet.absoluteFill,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micTrash: {
    backgroundColor: colors.danger,
  },
}));

const useStyles = () => useChatStyles(useLocalStyles());
