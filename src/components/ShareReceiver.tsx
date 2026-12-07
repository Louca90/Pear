import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { addShareListener, setShareShortcuts, SharedMedia, takeSharedMedia } from '../../modules/pear-native';
import { getContactProfile, getLastMessage } from '../chat/database';
import { nativeCopy } from '../chat/media';
import { chat } from '../chat/manager';
import { t } from '../i18n';
import { log } from '../log';
import { Contact } from '../storage';
import { ContactPickerSheet } from './ContactPickerSheet';
import { showDialog } from './dialog';

const SHARE_STALE_MS = 2 * 60_000;

// Les contacts proposés dans le menu Partager : les 4 avec qui on a parlé le plus récemment.
function recentShortcuts(contacts: Contact[]) {
  return contacts
    .filter((contact) => !contact.pending)
    .map((contact) => ({ key: contact.publicKey, name: contact.name, at: getLastMessage(contact.publicKey)?.created_at ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 4)
    .map(({ key, name }) => ({ key, name, photo: getContactProfile(key).photo_uri }));
}

// Photos, vidéos, fichiers, textes et liens partagés vers Pear depuis la galerie ou une autre app (lot 12) : on choisit un ou
// plusieurs contacts, chacun reçoit sa propre copie, chiffrée avec sa propre clé, puis la conversation
// s'ouvre. Rien ne part sans ce choix.
export function ShareReceiver({ contacts, ready, onSent }: { contacts: Contact[]; ready: boolean; onSent: (publicKey: string) => void }) {
  const [shared, setShared] = useState<SharedMedia[] | null>(null);
  const contactsRef = useRef(contacts);
  contactsRef.current = contacts;
  const sendRef = useRef<(items: SharedMedia[], keys: string[]) => Promise<void>>(async () => {});
  // Quand le partage en cours est arrivé, et quand l'app a été quittée.
  const sharedAt = useRef(0);
  const leftAt = useRef(0);

  const check = useCallback(() => {
    takeSharedMedia()
      .then((items) => {
        // Gardé jusqu'à ce que l'app soit ouverte (verrou) : voir plus bas.
        if (items.length > 0) {
          sharedAt.current = Date.now();
          setShared(items);
        }
      })
      .catch((e) => log.warn('partage reçu', e));
  }, []);

  // Les 4 contacts les plus récents sont proposés directement dans le menu Partager d'Android. Chaque
  // raccourci porte la photo de profil du contact : le menu Partager l'affiche en grand, avec la petite
  // icône de Pear en badge. La liste est relue au moment de la publier (une photo changée ou un contact
  // supprimé sans nouveau rendu de l'écran passe aussi), et republiée en quittant l'app : c'est là qu'on
  // ouvre la galerie pour partager.
  const recentJson = JSON.stringify(recentShortcuts(contacts));
  const published = useRef<string | null>(null);
  const publish = useCallback(() => {
    const wanted = recentShortcuts(contactsRef.current);
    const json = JSON.stringify(wanted);
    if (json === published.current) return;
    published.current = json;
    // Les photos, chiffrées sur le disque, sont passées au code natif par une copie déchiffrée à part,
    // effacée une fois les raccourcis faits.
    const copies: { delete: () => void; exists: boolean }[] = [];
    Promise.all(
      wanted.map(async ({ key, name, photo }) => {
        // version : le fichier chiffré de la photo, nouveau à chaque photo reçue. Android garde l'icône
        // d'un raccourci en cache : une version différente lui fait refaire le raccourci.
        const version = `${photo ?? ''}|${name}`;
        if (!photo) return { key, name, version };
        try {
          const copy = await nativeCopy(photo);
          copies.push(copy);
          return { key, name, version, photo: decodeURI(copy.uri.replace(/^file:[/][/]/, '')) };
        } catch (e) {
          log.warn('photo du raccourci', e);
          // Sans photo : pas de champ « photo » du tout (un champ vide faisait refuser toute la liste par
          // le code natif, et les raccourcis n'étaient jamais mis à jour).
          return { key, name, version };
        }
      }),
    )
      .then((shortcuts) => setShareShortcuts(shortcuts))
      .catch((e) => {
        published.current = null;
        log.warn('raccourcis de partage', e);
      })
      .finally(() => {
        for (const copy of copies) {
          try {
            if (copy.exists) copy.delete();
          } catch (e) {
            log.warn('photo du raccourci', e);
          }
        }
      });
  }, []);
  useEffect(() => {
    if (ready) publish();
  }, [ready, recentJson, publish]);
  useEffect(() => {
    if (!ready) return;
    const subscription = AppState.addEventListener('change', (next) => next !== 'active' && publish());
    return () => subscription.remove();
  }, [ready, publish]);

  // Un sélecteur laissé ouvert en quittant l'app ne revient pas des heures plus tard : au-delà de 2 minutes
  // dehors, le partage est abandonné (pas un nouveau, arrivé pendant le retour).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') leftAt.current = Date.now();
      else if (next === 'active' && sharedAt.current < leftAt.current && Date.now() - leftAt.current > SHARE_STALE_MS) setShared(null);
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!ready) return;
    check();
    const share = addShareListener(check);
    const state = AppState.addEventListener('change', (next) => next === 'active' && check());
    return () => {
      share.remove();
      state.remove();
    };
  }, [ready, check]);

  // Partage vers un contact du menu Partager : part dès que l'app est ouverte.
  const directTarget = ready && shared?.[0]?.contact && contacts.some((contact) => contact.publicKey === shared[0].contact && !contact.pending) ? shared[0].contact : null;
  useEffect(() => {
    if (!directTarget || !shared) return;
    const items = shared;
    setShared(null);
    void sendRef.current(items, [directTarget]);
  }, [directTarget, shared]);

  const sendTo = async (items: SharedMedia[], keys: string[]) => {
    try {
      for (const [index, key] of keys.entries()) {
        for (const item of items) {
          // Un texte ou un lien partagé devient un message.
          if (item.text) {
            chat.send(key, item.text);
            continue;
          }
          // L'envoi déplace le fichier du cache : chaque contact sauf le dernier reçoit une copie.
          // Photo, vidéo, ou n'importe quel autre fichier (envoyé comme document, avec son nom).
          const video = item.mime.startsWith('video/');
          const image = item.mime.startsWith('image/') && item.mime !== 'image/svg+xml';
          await chat.sendFile(key, {
            uri: item.uri,
            name: video ? 'video.mp4' : image ? 'photo.jpg' : (item.name ?? t('partage.fichier')),
            size: item.size,
            mime: item.mime,
            kind: video ? 'video' : image ? 'image' : 'file',
            keepSource: index < keys.length - 1,
          });
        }
      }
      if (keys[0]) onSent(keys[0]);
    } catch (e) {
      showDialog(t('chat.envoiImpossible'), String(e));
    }
  };
  sendRef.current = sendTo;
  // Après sendRef : un partage vers un contact choisi dans le menu Partager (raccourci) part sans sélecteur,
  // donc sans que shared soit rempli. Placé avant, ce retour laissait sendRef vide : l'app s'ouvrait et
  // rien ne partait.
  // Choisi directement dans le menu Partager, le contact est déjà connu : envoi sans sélecteur, et
  // seulement l'app ouverte (jamais derrière le verrou).
  const target = shared?.[0]?.contact;
  const direct = !!target && contacts.some((contact) => contact.publicKey === target && !contact.pending);
  // Verrouillée (ou pas encore ouverte) : la feuille et l'envoi attendent le déverrouillage.
  if (!shared || !ready || direct) return null;
  const send = (keys: string[]) => {
    const items = shared;
    setShared(null);
    return sendTo(items, keys);
  };

  return (
    <ContactPickerSheet
      title={shared.length > 1 ? t('partage.envoyerPlusieurs', { n: shared.length }) : t('partage.envoyer')}
      contacts={contacts.filter((contact) => !contact.pending)}
      onSend={send}
      onClose={() => setShared(null)}
    />
  );
}
