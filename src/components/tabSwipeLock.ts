import { useRef } from 'react';
import { GestureStateManager, usePanGesture } from 'react-native-gesture-handler';

// Glisser entre les onglets (Accueil, Appareil photo, Carte, Profil). Le geste passe par
// react-native-gesture-handler : sur Android, une liste qui défile prend les glissés avant les gestes de
// React Native, si bien qu'un PanResponder posé autour des pages ne recevait jamais rien sur l'Accueil ni
// sur le Profil. Le geste de gesture-handler s'active en même temps que la liste : un glissé horizontal
// change d'onglet, un glissé vertical (qui le fait échouer) reste au défilement. Porté de Nébula 1.1.19.
//
// App.tsx fait bouger les pages (setTabSwipeHandlers) ; le geste est posé sur toutes les pages (sauf la
// carte), et sur la carte seulement sur le panneau du bas (MapScreen), la carte gardant ses glissés.

// Une zone qui garde le doigt (la bande des filtres et le déclencheur de la caméra, les catégories de
// l'accueil) : tant qu'elle est touchée, le glissé entre onglets ne part pas. Vérifié à chaque mouvement
// avant que le geste ne s'active : une fois actif, il couperait le geste de la zone (le déclencheur
// refusait de lâcher le doigt, gesture-handler passe outre).
let locked = false;

export function lockTabSwipe(value: boolean) {
  locked = value;
}

export function isTabSwipeLocked() {
  return locked;
}

type Handlers = {
  // Un onglet est affiché (et pas un écran par-dessus).
  allowed: () => boolean;
  move: (dx: number) => void;
  // vx : points par milliseconde.
  release: (dx: number, vx: number) => void;
  cancel: () => void;
};

let handlers: Handlers | null = null;

export function setTabSwipeHandlers(next: Handlers) {
  handlers = next;
}

// Les bords de l'écran restent au retour par geste d'Android.
export const TAB_EDGE = 28;
// Au-delà de ce glissé horizontal, le geste part ; un glissé d'abord vertical le fait échouer.
const ACTIVE_X = 20;
const FAIL_Y = 14;

export function useTabSwipeGesture(enabled: boolean, { edges = false }: { edges?: boolean } = {}) {
  const active = useRef(false);
  return usePanGesture({
    enabled,
    runOnJS: true,
    disableReanimated: true,
    maxPointers: 1,
    activeOffsetX: [-ACTIVE_X, ACTIVE_X],
    failOffsetY: [-FAIL_Y, FAIL_Y],
    hitSlop: edges ? { left: -TAB_EDGE, right: -TAB_EDGE } : undefined,
    onTouchesDown: (event) => {
      if (locked || !handlers?.allowed()) GestureStateManager.fail(event.handlerTag);
    },
    onTouchesMove: (event) => {
      if (!active.current && (locked || !handlers?.allowed())) GestureStateManager.fail(event.handlerTag);
    },
    onActivate: () => {
      active.current = true;
    },
    onUpdate: (event) => {
      if (active.current) handlers?.move(event.translationX);
    },
    onDeactivate: (event) => {
      if (!active.current) return;
      active.current = false;
      // Geste coupé (un autre geste ou le système a pris le doigt) : la page revient, pas de changement d'onglet.
      if (event.canceled) handlers?.cancel();
      else handlers?.release(event.translationX, event.velocityX / 1000);
    },
    onFinalize: () => {
      if (!active.current) return;
      active.current = false;
      handlers?.cancel();
    },
  });
}
