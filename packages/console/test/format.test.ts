import { describe, expect, it } from 'vitest';
import {
  barGeometry,
  connectionTone,
  formatDuration,
  freshness,
  holds,
  isoTime,
  outcomeTone,
  relativeTime,
  signalTone,
  sinceFor,
  versionLabel,
} from '../src/app/format.js';

describe('format', () => {
  it('normalizes times and refuses invalid ones', () => {
    expect(isoTime('2026-12-06T10:00:00.000Z')).toBe('2026-12-06T10:00:00.000Z');
    expect(isoTime('not a time')).toBeNull();
    expect(isoTime(null)).toBeNull();
  });

  it('describes relative times', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    expect(relativeTime('2026-12-06T09:59:30Z', now)).toMatch(/second|just now/);
    expect(relativeTime('2026-12-06T08:00:00Z', now)).toMatch(/2 h|2 hours/);
    expect(relativeTime(undefined, now)).toBeNull();
  });

  it('formats durations', () => {
    expect(formatDuration(null)).not.toBe('');
    expect(formatDuration(12)).toMatch(/12/);
    expect(formatDuration(1500)).toMatch(/1\.5/);
  });

  it('maps outcomes, connection states and signals to tones', () => {
    expect(outcomeTone('success')).toBe('ok');
    expect(outcomeTone('error')).toBe('error');
    expect(connectionTone('active', false)).toBe('unknown');
    expect(signalTone('healthy')).toBe('ok');
    expect(signalTone('failing')).toBe('error');
    expect(signalTone('whatever')).toBe('unknown');
  });

  it('marks data stale or unknown instead of fresh when it is not', () => {
    expect(freshness(undefined, false, 10, 5)).toBe('unknown');
    expect(freshness(1, true, 2, 5)).toBe('stale');
    expect(freshness(1, false, 100, 5)).toBe('stale');
    expect(freshness(1, false, 3, 5)).toBe('fresh');
  });

  it('anchors the window at whole seconds in UTC', () => {
    expect(sinceFor(1, Date.parse('2026-12-06T10:00:00.900Z'))).toBe('2026-12-06T09:00:00Z');
  });

  it('keeps waterfall bars inside the track and visible', () => {
    expect(barGeometry(0, 50, 100)).toEqual({ left: 0, width: 50 });
    expect(barGeometry(99, 0, 100)).toEqual({ left: 99, width: 0.5 });
    expect(barGeometry(80, 50, 100)).toEqual({ left: 80, width: 20 });
    expect(barGeometry(0, 1, 0)).toEqual({ left: 0, width: 100 });
  });

  it('checks scopes exactly', () => {
    expect(holds(['mcp:manage'], 'mcp:manage')).toBe(true);
    expect(holds(['mcp:manager'], 'mcp:manage')).toBe(false);
    expect(holds(undefined, 'mcp:manage')).toBe(false);
  });

  it('labels a version with exactly one leading v', () => {
    expect(versionLabel('0.1.0')).toBe('v0.1.0');
    expect(versionLabel('v0.1.0')).toBe('v0.1.0');
    expect(versionLabel('V2.0.0-rc.1')).toBe('v2.0.0-rc.1');
    expect(versionLabel(' 0.0.0-development ')).toBe('v0.0.0-development');
    expect(versionLabel('')).toBe('unknown');
    expect(versionLabel(undefined)).toBe('unknown');
  });
});
