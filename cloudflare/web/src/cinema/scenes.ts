export type Accent = 'cyan' | 'amber' | 'azure';

/** 画面を1つの区画として見せるための定義。演出の強さは、ここの`intensity`だけで変える。 */
export interface Scene {
  code: string;
  name: string;
  accent: Accent;
  /** `full`は背景を動かし続ける。`calm`は1枚の絵にとどめ、読む・書く画面の邪魔をしない。 */
  intensity: 'full' | 'calm';
}

export const ACCENT_RGB: Record<Accent, string> = {
  cyan: '45, 212, 245',
  amber: '255, 138, 46',
  azure: '86, 140, 255',
};

const scenes: [RegExp, Scene][] = [
  [/^\/$/, { code: '01', name: 'MAIN DECK', accent: 'cyan', intensity: 'full' }],
  [/^\/(sign-in|sign-up)(\/|$)/, { code: '00', name: 'GATE', accent: 'cyan', intensity: 'full' }],
  [/^\/dashboard$/, { code: '02', name: 'OBSERVATORY', accent: 'azure', intensity: 'calm' }],
  [/^\/projects$/, { code: '03', name: 'CONTROL ROOM', accent: 'amber', intensity: 'calm' }],
  [/^\/search$/, { code: '04', name: 'SCANNER', accent: 'cyan', intensity: 'calm' }],
  [/^\/settings\//, { code: '05', name: 'KEY VAULT', accent: 'amber', intensity: 'calm' }],
  [/^\/p\/[^/]+$/, { code: '10', name: 'SECTOR', accent: 'amber', intensity: 'calm' }],
  [/^\/p\/[^/]+\/graph$/, { code: '11', name: 'NEURAL CORE', accent: 'azure', intensity: 'calm' }],
  [/^\/p\/[^/]+\/memories$/, { code: '12', name: 'ARCHIVE', accent: 'cyan', intensity: 'calm' }],
  [/^\/p\/[^/]+\/memories\/[^/]+$/, { code: '13', name: 'RECORD', accent: 'cyan', intensity: 'calm' }],
  [/^\/p\/[^/]+\/memories\/[^/]+\/edit$/, { code: '14', name: 'WORKSHOP', accent: 'amber', intensity: 'calm' }],
];

const unknown: Scene = { code: '--', name: 'NO SIGNAL', accent: 'amber', intensity: 'calm' };

export function sceneFor(pathname: string): Scene {
  return scenes.find(([pattern]) => pattern.test(pathname))?.[1] ?? unknown;
}
