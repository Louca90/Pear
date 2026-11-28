import { useCallback, useEffect, useState } from 'react';
import { AppState, Platform, Text, View } from 'react-native';
import Reanimated from 'react-native-reanimated';
import notifee from '@notifee/react-native';
import { BatteryCharging, BellRing, Settings } from 'lucide-react-native';

import { Button } from '../../components/ui';
import { t } from '../../i18n';
import { log } from '../../log';
import { enterUp, exitFade } from '../../motion';
import { checkPermissions, PermissionState, requestPermission } from '../../onboarding/permissions';
import { createStyles, radius, spacing } from '../../theme';

type Missing = { notifications: PermissionState; battery: PermissionState } | null;

// Samsung met en veille les apps qu'il juge peu utilisées (listes « Applications en veille » et « en
// veille prolongée ») : leurs pushs n'arrivent plus avant l'ouverture. Le réglage est à part.
const isSamsung = () => String((Platform.constants as { Manufacturer?: string }).Manufacturer ?? '').toLowerCase() === 'samsung';

// Sans notifications ou avec la batterie « optimisée », Android retarde (ou bloque) les messages quand
// l'app est en arrière-plan. La carte le dit sur l'accueil, avec le bouton qui règle le problème, et
// disparaît une fois réglé.
export function BackgroundCard() {
  const styles = useStyles();
  const [missing, setMissing] = useState<Missing>(null);

  const refresh = useCallback(() => {
    checkPermissions(['notifications', 'battery'])
      .then((states) => {
        const notifications = states.notifications ?? 'granted';
        const battery = states.battery ?? 'granted';
        setMissing(notifications === 'granted' && battery === 'granted' ? null : { notifications, battery });
      })
      .catch((e) => log.warn('autorisations', e));
  }, []);

  // Le réglage se fait hors de l'app : relu à chaque retour.
  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  if (!missing) return null;
  const notificationsOff = missing.notifications !== 'granted';
  const samsung = !notificationsOff && isSamsung();
  const fix = () => {
    const id = notificationsOff ? 'notifications' : 'battery';
    requestPermission(id, notificationsOff ? missing.notifications : missing.battery)
      .then(refresh)
      .catch((e) => log.warn('autorisation', e));
  };

  return (
    <Reanimated.View entering={enterUp(8, 260, 60)} exiting={exitFade()} style={styles.card}>
      <Text style={styles.title}>{notificationsOff ? t('veille.fondNotifTitre') : t('veille.fondTitre')}</Text>
      <Text style={styles.text}>{notificationsOff ? t('veille.fondNotifTexte') : t('veille.fondTexte')}</Text>
      {samsung && <Text style={styles.text}>{t('veille.fondSamsung')}</Text>}
      <View style={styles.actions}>
        <Button label={t('veille.fondAutoriser')} icon={notificationsOff ? BellRing : BatteryCharging} onPress={fix} />
        {samsung && (
          <Button
            variant="secondary"
            label={t('veille.fondReglages')}
            icon={Settings}
            onPress={() => notifee.openPowerManagerSettings().catch(() => notifee.openBatteryOptimizationSettings())}
          />
        )}
      </View>
    </Reanimated.View>
  );
}

const useStyles = createStyles((colors) => ({
  card: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    marginBottom: spacing.md,
    padding: spacing.lg,
    gap: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  text: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textMuted,
  },
  actions: {
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
}));
