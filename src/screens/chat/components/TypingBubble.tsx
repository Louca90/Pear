import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Mic } from 'lucide-react-native';
import Reanimated, { cancelAnimation, Easing, interpolate, useAnimatedStyle, useSharedValue, withRepeat, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { Avatar } from '../../../components/ui';
import { EASE } from '../../../motion';
import { BubblePalette, createStyles, motion, spacing } from '../../../theme';
import { t } from '../../../i18n';

const DOT = 7;
const CYCLE_MS = 1200;
const STAGGER_MS = 160;

// Un point : il s'allume puis s'éteint, décalé du précédent, et monte de 3 points au même moment.
function Dot({ index, pulse, color }: { index: number; pulse: SharedValue<number>; color: string }) {
  const styles = useStyles();
  const start = (index * STAGGER_MS) / CYCLE_MS;
  const reduced = motion.reduced;
  const style = useAnimatedStyle(() => {
    if (reduced) return { opacity: 0.6 };
    const p = pulse.get();
    return {
      opacity: interpolate(p, [0, start, start + 0.2, start + 0.4, 1], [0.3, 0.3, 1, 0.3, 0.3]),
      transform: [{ translateY: interpolate(p, [0, start, start + 0.2, start + 0.4, 1], [0, 0, -3, 0, 0]) }],
    };
  });
  return <Reanimated.View style={[styles.dot, { backgroundColor: color }, style]} />;
}

const BARS = [0.45, 0.8, 1, 0.65, 0.9, 0.5, 0.75];
const BAR_HEIGHT = 16;

// Une barre d'onde : elle monte et descend, décalée de sa voisine, comme une voix qu'on capte.
function Bar({ index, peak, pulse, color }: { index: number; peak: number; pulse: SharedValue<number>; color: string }) {
  const styles = useStyles();
  const reduced = motion.reduced;
  const phase = index / BARS.length;
  const style = useAnimatedStyle(() => {
    if (reduced) return { transform: [{ scaleY: peak * 0.7 }] };
    const wave = Math.sin((pulse.get() + phase) * Math.PI * 2) * 0.5 + 0.5;
    return { transform: [{ scaleY: 0.25 + (peak - 0.25) * wave }] };
  });
  return <Reanimated.View style={[styles.bar, { backgroundColor: color }, style]} />;
}

// « enregistre un vocal… » : un micro et une petite onde qui bouge, à la place des trois points.
function RecordingContent({ pulse, palette }: { pulse: SharedValue<number>; palette: BubblePalette }) {
  const styles = useStyles();
  return (
    <>
      <Mic size={16} color={palette.text} strokeWidth={2.2} />
      <View style={styles.bars}>
        {BARS.map((peak, index) => (
          <Bar key={index} index={index} peak={peak} pulse={pulse} color={palette.muted} />
        ))}
      </View>
    </>
  );
}

// « écrit… » dans la liste : une bulle du contact avec trois points qui s'allument tour à tour.
// Pendant un vocal (recording), la même bulle montre un micro et une onde.
// Elle apparaît et disparaît en fondu (180 ms), sans rien pousser d'autre.
export function TypingBubble({
  typing,
  recording = false,
  palette,
  avatar,
}: {
  typing: boolean;
  recording?: boolean;
  palette: BubblePalette;
  avatar?: string | null;
}) {
  const styles = useStyles();
  const [shown, setShown] = useState(typing);
  // Pendant le fondu de sortie, la bulle garde ce qu'elle montrait (pas de saut vers les points).
  const [voice, setVoice] = useState(recording);
  useEffect(() => {
    if (typing) setVoice(recording);
  }, [typing, recording]);
  const appear = useSharedValue(typing ? 1 : 0);
  const pulse = useSharedValue(0);

  useEffect(() => {
    if (typing) setShown(true);
    const hide = () => setShown(false);
    appear.set(
      withTiming(typing ? 1 : 0, { duration: motion.small, easing: EASE }, (finished) => {
        if (finished && !typing) scheduleOnRN(hide);
      }),
    );
  }, [typing, appear]);

  useEffect(() => {
    if (!shown || motion.reduced) return;
    pulse.set(0);
    pulse.set(withRepeat(withTiming(1, { duration: CYCLE_MS, easing: Easing.linear }), -1));
    return () => cancelAnimation(pulse);
  }, [shown, pulse]);

  const rowStyle = useAnimatedStyle(() => ({ opacity: appear.get(), transform: [{ translateY: 6 * (1 - appear.get()) }] }));

  if (!shown) return null;
  return (
    <Reanimated.View accessibilityLabel={voice ? t('chat.enregistreVocal') : t('chat.ecrit')} style={[styles.row, rowStyle]}>
      <View style={styles.avatarSlot}>
        <Avatar uri={avatar} size={28} />
      </View>
      <View style={[styles.bubble, voice && styles.voiceBubble, { backgroundColor: palette.background }]}>
        {voice ? (
          <RecordingContent pulse={pulse} palette={palette} />
        ) : (
          [0, 1, 2].map((index) => <Dot key={index} index={index} pulse={pulse} color={palette.muted} />)
        )}
      </View>
    </Reanimated.View>
  );
}

const useStyles = createStyles(() => ({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    alignSelf: 'flex-start',
    gap: 6,
    marginTop: 10,
  },
  avatarSlot: {
    width: 28,
    marginBottom: 2,
  },
  bubble: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.md,
    height: 40,
    borderRadius: 20,
  },
  dot: {
    width: DOT,
    height: DOT,
    borderRadius: DOT / 2,
  },
  voiceBubble: {
    gap: 8,
  },
  bars: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    height: BAR_HEIGHT,
  },
  bar: {
    width: 3,
    height: BAR_HEIGHT,
    borderRadius: 1.5,
  },
}));
