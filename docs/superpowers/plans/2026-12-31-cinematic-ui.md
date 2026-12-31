# 動きのある画面への作り直し Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Web画面を、設計書のA案のとおり動きのある画面にする。

**Architecture:** 演出は`cloudflare/web/src/cinema/`に置き、既存の画面はデータとlinkを持ち続ける。画面ごとの区画名・色・強さは`scenes.ts`が決める。色と形は`globals.css`、演出は`cinema.css`に分ける。

**Tech Stack:** React 19、React Router 8、CSS 3D、Canvas 2D。依存は足さない。

**Spec:** `docs/superpowers/specs/2026-12-31-cinematic-ui-design.md`

## Global Constraints

- 機能・URL・API・CSP・依存packageを変えない。
- `prefers-reduced-motion: reduce`では完成した状態を表示する。
- 演出の要素は`aria-hidden`とし、`textContent`や読み上げに余計な文字を足さない。

## Review Focus

- Canvasの`getContext`が`null`でも画面が動く。
- プロジェクトが0件・1件・多数、件数が0でも立体と一覧が崩れない。
- 修飾キー付きのクリック(新しいtab)を、寄る演出が横取りしない。
- 演出の途中で別の画面へ移っても、遅れた画面遷移が起きない。
- 同じ画面のquery変更(絞り込み・検索)では場面転換しない。

### Task 1: 区画の定義と動きの設定

**Files:** Create `web/src/cinema/scenes.ts`, `web/src/cinema/motion.ts`; Test `web/test/cinema.test.tsx`

**Interfaces:** `sceneFor(pathname: string): Scene`、`Scene = { code; name; accent: 'cyan' | 'amber' | 'azure'; intensity: 'full' | 'calm' }`、`useReducedMotion(): boolean`

- [x] `sceneFor`が全routeで区画を返し、`full`はトップとログインだけであることのtestを書き、失敗を確かめてから実装する。

### Task 2: 外枠(背景・場面転換)

**Files:** Create `Backdrop.tsx`, `SceneTransition.tsx`, `canvas.ts`; Modify `routes.tsx`

- [x] pathnameが変わると転換し、queryだけの変更と「動きを減らす」では転換しないtestを書き、失敗を確かめてから実装する。

### Task 3: ログイン

**Files:** Create `TitleSequence.tsx`, `block-assembly.ts`; Modify `SignPage.tsx`

- [x] 演出中もbuttonが押せること、クリックとキーで完成状態になること、2回目は完成状態で始まることのtestを書き、失敗を確かめてから実装する。

### Task 4: トップとプロジェクト

**Files:** Create `DeckStage.tsx`, `deck-layout.ts`; Modify `ProjectsView.tsx`, `ProjectView.tsx`

- [x] 一覧のlink・件数・日時、クリックで寄ってから移ること、修飾キー、途中の離脱のtestを書き、失敗を確かめてから実装する。

### Task 5: ダッシュボードとグラフ

**Files:** Create `ReelNumber.tsx`; Modify `DashboardOverview.tsx`, `DailyLineChart.tsx`, `KgGraph.tsx`

- [x] 数字の`textContent`が値と一致すること、線が多いときは選んだ記憶の線だけが流れることのtestを書き、失敗を確かめてから実装する。

### Task 6: 見た目と確認

**Files:** Modify `globals.css`; Create `cinema.css`; Modify `AGENTS.md`

- [x] `globals.css`を書き直す。ローカルのWorkerで全画面を1280pxと390pxで撮り、横のはみ出し・consoleのエラー・「動きを減らす」設定を確かめる。
- [x] 全test・lint・型検査・buildを実行し、最終レビューを受ける。重要な指摘3件(遅れた遷移、ログインの枠のちらつき、件数が多いときの立体の位置)を直した。
