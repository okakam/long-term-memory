import { Link } from 'react-router';

import { Logo } from '../cinema/Logo';
import { AuthControls } from './AuthControls';

export function Header() {
  return (
    <header className="app-header">
      <Link className="brand" to="/"><Logo /><span>Long term memory</span></Link>
      <nav aria-label="メインナビゲーション">
        <Link to="/dashboard">ダッシュボード</Link>
        <Link to="/">プロジェクト</Link>
        <Link to="/projects">プロジェクト管理</Link>
        <Link to="/search">検索</Link>
        <Link to="/settings/tokens">設定</Link>
        <AuthControls />
      </nav>
    </header>
  );
}
