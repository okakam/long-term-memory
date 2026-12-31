import type { Shot } from './terrain';

export type Accent = 'cyan' | 'amber' | 'azure';

/** 画面を1つの区画として見せるための定義。演出の強さは、ここの`intensity`だけで変える。 */
export interface Scene {
  code: string;
  name: string;
  accent: Accent;
  /** `full`は背景を動かし続ける。`calm`は1枚の絵にとどめ、読む・書く画面の邪魔をしない。 */
  intensity: 'full' | 'calm';
  /** 背景の地形を、どこから見るか。 */
  shot: Shot;
}

export const ACCENT_RGB: Record<Accent, string> = {
  cyan: '45, 212, 245',
  amber: '255, 168, 76',
  azure: '86, 140, 255',
};

/** 作業画面の構図。地形をほぼ真上から見下ろし、地図のように静かに敷く。 */
const survey = (x: number, z: number, height = 14): Shot => ({ eye: [x, height, z - 4.5], look: [x, 0, z + 0.6], gate: 0, light: 0.44, survey: 0.6 });

const scenes: [RegExp, Scene][] = [
  [/^\/$/, { code: '01', name: 'MAIN DECK', accent: 'cyan', intensity: 'full', shot: { eye: [-10.5, 5.6, -18], look: [-6.6, 1.3, -6], gate: 0, light: 1, survey: 1 } }],
  [/^\/(sign-in|sign-up)(\/|$)/, { code: '00', name: 'GATE', accent: 'cyan', intensity: 'full', shot: { eye: [0, 1.7, -6], look: [0, 4.6, 15], gate: 1, light: 0.9, survey: 0 } }],
  [/^\/dashboard$/, { code: '02', name: 'OBSERVATORY', accent: 'azure', intensity: 'calm', shot: survey(9, -9) }],
  [/^\/projects$/, { code: '03', name: 'CONTROL ROOM', accent: 'amber', intensity: 'calm', shot: survey(12, 2) }],
  [/^\/search$/, { code: '04', name: 'SCANNER', accent: 'cyan', intensity: 'calm', shot: survey(3, -12) }],
  [/^\/settings\//, { code: '05', name: 'KEY VAULT', accent: 'amber', intensity: 'calm', shot: survey(13, 9) }],
  [/^\/p\/[^/]+$/, { code: '10', name: 'SECTOR', accent: 'amber', intensity: 'calm', shot: survey(-11, -4) }],
  [/^\/p\/[^/]+\/graph$/, { code: '11', name: 'NEURAL CORE', accent: 'azure', intensity: 'calm', shot: survey(-13, 3) }],
  [/^\/p\/[^/]+\/memories$/, { code: '12', name: 'ARCHIVE', accent: 'cyan', intensity: 'calm', shot: survey(-6, -1) }],
  [/^\/p\/[^/]+\/memories\/[^/]+$/, { code: '13', name: 'RECORD', accent: 'cyan', intensity: 'calm', shot: survey(-7, 5) }],
  [/^\/p\/[^/]+\/memories\/[^/]+\/edit$/, { code: '14', name: 'WORKSHOP', accent: 'amber', intensity: 'calm', shot: survey(-12, 9) }],
];

const unknown: Scene = { code: '--', name: 'NO SIGNAL', accent: 'amber', intensity: 'calm', shot: survey(8, 13) };

export function sceneFor(pathname: string): Scene {
  // React Routerは末尾の/を無視して画面を選ぶので、ここでも揃える。
  const path = pathname.replace(/(.)\/+$/, '$1');
  return scenes.find(([pattern]) => pattern.test(path))?.[1] ?? unknown;
}
