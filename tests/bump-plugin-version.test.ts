import { describe, expect, it } from 'bun:test';
import { computeNextPluginVersion } from '../scripts/bump-plugin-version';

describe('computeNextPluginVersion', () => {
  it('aligns major.minor and resets patch when package.json is ahead', () => {
    expect(computeNextPluginVersion('0.32.0', '0.31.4', false)).toBe('0.32.0');
    expect(computeNextPluginVersion('1.0.0', '0.31.4', false)).toBe('1.0.0');
  });

  it('uses .0 when package.json is ahead and plugin content also changed', () => {
    expect(computeNextPluginVersion('0.32.0', '0.31.4', true)).toBe('0.32.0');
  });

  it('increments patch when plugin content changed on the same minor line', () => {
    expect(computeNextPluginVersion('0.31.2', '0.31.4', true)).toBe('0.31.5');
  });

  it('returns null for a package.json patch release with no plugin content changes', () => {
    expect(computeNextPluginVersion('0.31.1', '0.31.0', false)).toBeNull();
  });
});
