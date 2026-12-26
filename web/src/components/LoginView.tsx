import { useState, type FormEvent } from 'react';
import { AppLogo } from './BrandIcons';

interface LoginViewProps {
  busy: boolean;
  error: string | null;
  onLogin: (passcode: string) => void;
}

export function LoginView({ busy, error, onLogin }: LoginViewProps) {
  const [passcode, setPasscode] = useState('');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!passcode.trim() || busy) return;
    onLogin(passcode);
  };

  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={handleSubmit}>
        <AppLogo size={58} />
        <h1 className="login-title">MultiAgent</h1>
        <p className="login-sub">连接你的电脑桌面端 Antigravity · Claude Code · Codex</p>
        <input
          type="password"
          className="login-input"
          placeholder="输入访问口令"
          autoComplete="current-password"
          value={passcode}
          onChange={(e) => setPasscode(e.target.value)}
          disabled={busy}
          autoFocus
        />
        {error && (
          <div style={{ color: 'var(--danger)', fontSize: 13.5, marginBottom: 12, width: '100%', textAlign: 'left' }}>
            {error}
          </div>
        )}
        <button type="submit" className="primary-btn" disabled={!passcode.trim() || busy}>
          {busy ? '验证中…' : '解锁进入'}
        </button>
      </form>
    </div>
  );
}
