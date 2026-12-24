import { expect, it } from 'vitest';
import { parseSecurityLayers, SECURITY_LAYERS } from '../src/config.js';

it('couches de sécurité : aucune par défaut, faute de frappe refusée', () => {
  expect(parseSecurityLayers(undefined)).toEqual([]);
  expect(parseSecurityLayers('none')).toEqual([]);
  expect(parseSecurityLayers('all')).toEqual([...SECURITY_LAYERS]);
  expect(parseSecurityLayers(['tests', 'tests'])).toEqual(['tests']);
  expect(parseSecurityLayers('commands, outside')).toEqual(['commands', 'outside']);
  expect(() => parseSecurityLayers('test')).toThrow(/inconnue/);
  expect(() => parseSecurityLayers(true)).toThrow(/liste/);
});
