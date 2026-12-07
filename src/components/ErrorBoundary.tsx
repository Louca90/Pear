import { t } from '../i18n';
import { Component, ReactNode } from 'react';
import { Platform, Text, ToastAndroid, View } from 'react-native';
import { Directory, File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { FileText, RotateCw } from 'lucide-react-native';

import { exportLog, log } from '../log';
import { createStyles, radius, spacing } from '../theme';
import { Button } from './ui';

// Un seul export à la fois : un deuxième appui pendant que le panneau s'ouvre échouait (« Another share
// request is being processed »).
let exporting = false;

// Partage le journal (fichier texte) : il ne contient ni message ni clé.
export async function shareLog() {
  if (exporting) return;
  exporting = true;
  try {
    await Sharing.shareAsync(exportLog(), { mimeType: 'text/plain', dialogTitle: t('erreur.journal') });
  } catch (e) {
    log.warn('export du journal', e);
  } finally {
    exporting = false;
  }
}

// Enregistre le journal dans un dossier choisi (Téléchargements, Documents…), sans passer par une autre app.
export async function saveLog() {
  if (exporting) return;
  exporting = true;
  try {
    const copy = new File(exportLog());
    const folder = await Directory.pickDirectoryAsync();
    folder.createFile(copy.name, 'text/plain').write(copy.textSync());
    if (Platform.OS === 'android') ToastAndroid.show(t('diag.journalEnregistre'), ToastAndroid.SHORT);
  } catch (e) {
    // Fermer le sélecteur sans choisir n'est pas une erreur.
    if (!String(e).includes('cancel')) {
      log.warn('enregistrement du journal', e);
      if (Platform.OS === 'android') ToastAndroid.show(t('diag.journalEchec'), ToastAndroid.SHORT);
    }
  } finally {
    exporting = false;
  }
}

// Ce qu'on affiche quand quelque chose a planté, à la place d'un écran blanc.
export function ErrorScreen({ detail, onRetry }: { detail?: string; onRetry: () => void }) {
  const styles = useStyles();
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{t('erreur.titre')}</Text>
      <Text style={styles.text}>{t('erreur.aide')}</Text>
      {detail && (
        <View style={styles.detail}>
          <Text style={styles.detailText} numberOfLines={6}>{detail}</Text>
        </View>
      )}
      <View style={styles.actions}>
        <Button label={t('erreur.relancer')} icon={RotateCw} onPress={onRetry} />
        <Button label={t('erreur.exporterJournal')} icon={FileText} variant="secondary" onPress={shareLog} />
      </View>
    </View>
  );
}

type Props = { name: string; children: ReactNode };

// Une erreur pendant l'affichage n'emporte que la zone concernée : un écran, ou l'app en dernier recours.
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    log.error(`affichage (${this.props.name})`, error);
  }

  render() {
    if (this.state.error) return <ErrorScreen detail={this.state.error.message} onRetry={() => this.setState({ error: null })} />;
    return this.props.children;
  }
}

const useStyles = createStyles((colors) => ({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
    justifyContent: 'center',
    padding: spacing.lg,
    gap: spacing.md,
  },
  title: {
    fontSize: 24,
    fontWeight: '600',
    color: colors.text,
  },
  text: {
    fontSize: 16,
    lineHeight: 22,
    color: colors.textMuted,
  },
  detail: {
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
  },
  detailText: {
    fontSize: 13,
    color: colors.text,
  },
  actions: {
    gap: spacing.sm,
    marginTop: spacing.md,
  },
}));
