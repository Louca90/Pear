import { describe, expect, it } from '@jest/globals';

import { hasUnseen, keepSeen, parseSeen } from './permissionDot';

describe('point des autorisations', () => {
  it("s'affiche pour une autorisation manquante jamais vue", () => {
    expect(hasUnseen(['battery'], [])).toBe(true);
  });

  it('disparaît une fois la page vue', () => {
    expect(hasUnseen(['battery', 'camera'], ['battery', 'camera'])).toBe(false);
  });

  it('revient pour une autre autorisation qui manque', () => {
    expect(hasUnseen(['battery', 'notifications'], ['battery'])).toBe(true);
  });

  it('revient pour une autorisation donnée puis retirée', () => {
    const seen = keepSeen(['battery', 'camera'], ['camera']);
    expect(seen).toEqual(['camera']);
    expect(hasUnseen(['battery', 'camera'], seen)).toBe(true);
  });

  it('rien ne manque : pas de point', () => {
    expect(hasUnseen([], ['battery'])).toBe(false);
  });

  it('lit la liste enregistrée', () => {
    expect(parseSeen(null)).toEqual([]);
    expect(parseSeen('')).toEqual([]);
    expect(parseSeen('battery,camera')).toEqual(['battery', 'camera']);
  });
});
