import { ReactNode, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Reanimated, { Easing, interpolate, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Pin, PinOff } from 'lucide-react-native';

import { haptics } from '../../haptics';
import { createStyles, radius, spacing, useColors } from '../../theme';
import { SWIPE_THRESHOLD, swipeOutcome } from './listFormat';

const MAX_PULL = 112;
const BACK_MS = 200;
const EASING = Easing.bezier(0.2, 0.8, 0.2, 1);

type Props = {
  pinned: boolean;
  onPin: () => void;
  children: ReactNode;
};

// Une ligne qu'on glisse vers la droite pour l'épingler. Une vibration légère prévient quand le seuil de
// 72 points est franchi, puis la ligne revient sans rebond. Vers la gauche, la ligne ne bouge pas : le glissé
// part vers l'onglet suivant, depuis n'importe où dans la liste (« Marquer comme lu » reste dans le menu
// d'une conversation maintenue). gesture-handler + Reanimated : la ligne suit le doigt sur le fil de
// l'interface ; un glissement vertical laisse défiler la liste.
export function SwipeRow({ pinned, onPin, children }: Props) {
  const colors = useColors();
  const styles = useStyles();
  const x = useSharedValue(0);
  const armed = useSharedValue(false);
  const live = useRef(onPin);
  live.current = onPin;
  const select = () => haptics.select();
  const finish = (outcome: 'pin' | null) => {
    if (outcome === 'pin') live.current();
  };

  const gesture = usePanGesture({
    // S'active seulement vers la droite (au-delà de 12 points) ; vers la gauche, échoue dès 12 points et
    // laisse le glissé entre onglets partir.
    activeOffsetX: 12,
    failOffsetX: -12,
    failOffsetY: [-12, 12],
    onActivate: () => {
      'worklet';
      armed.set(false);
    },
    onUpdate: (event) => {
      'worklet';
      const dx = Math.min(MAX_PULL, Math.max(0, event.translationX));
      x.set(dx);
      const past = swipeOutcome(dx) !== null;
      if (past !== armed.get()) {
        armed.set(past);
        if (past) scheduleOnRN(select);
      }
    },
    onDeactivate: (event) => {
      'worklet';
      if (!event.canceled) scheduleOnRN(finish, swipeOutcome(event.translationX));
    },
    onFinalize: () => {
      'worklet';
      x.set(withTiming(0, { duration: BACK_MS, easing: EASING }));
    },
  });

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));
  const pinStyle = useAnimatedStyle(() => ({ opacity: interpolate(x.get(), [0, SWIPE_THRESHOLD], [0, 1], 'clamp') }));

  return (
    <View>
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        <Reanimated.View style={[styles.action, styles.left, pinStyle]}>
          {pinned ? <PinOff size={22} color={colors.text} strokeWidth={1.75} /> : <Pin size={22} color={colors.text} strokeWidth={1.75} />}
        </Reanimated.View>
      </View>
      <GestureDetector gesture={gesture}>
        <Reanimated.View style={[{ backgroundColor: colors.background }, rowStyle]}>{children}</Reanimated.View>
      </GestureDetector>
    </View>
  );
}

const useStyles = createStyles((colors) => ({
  action: {
    position: 'absolute',
    top: 4,
    bottom: 4,
    width: 56,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  left: {
    left: spacing.md,
  },
}));
