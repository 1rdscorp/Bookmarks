import { api } from '../api.js';
import { $, clear, field, h } from '../dom.js';
import { icon } from '../icons.js';

/** Sign in / create account screen. */
export function renderAuth(status, onDone) {
  const root = clear($('#app'));
  let mode = status.firstUser ? 'register' : 'login';
  const card = h('div.auth-card');
  root.append(h('div.auth-page',
    h('header.auth-top', h('span.brand-mark', icon('bookmark')), h('span.brand-name', status.appName)),
    h('div.auth-center', card)));

  const render = () => {
    clear(card);
    const username = h('input.input', { type: 'text', autocomplete: 'username', required: true, autofocus: true, autocapitalize: 'none', spellcheck: 'false' });
    const password = h('input.input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', required: true, minlength: mode === 'login' ? null : 8 });
    const displayName = h('input.input', { type: 'text', autocomplete: 'name', placeholder: 'Optional' });
    const error = h('p.auth-error', { role: 'alert' });
    const submit = h('button.btn.btn-primary.btn-block', { type: 'submit' }, mode === 'login' ? 'Sign in' : 'Create account');
    const form = h('form.form', {
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        submit.disabled = true;
        try {
          const body = { username: username.value.trim(), password: password.value };
          if (mode === 'register') body.displayName = displayName.value.trim();
          const res = await api.post(`/api/auth/${mode}`, body);
          onDone(res.user);
        } catch (err) {
          error.textContent = err.message;
          submit.disabled = false;
        }
      },
    },
    h('h1.auth-title', mode === 'login' ? 'Sign in' : status.firstUser ? 'Create the first account' : 'Create an account'),
    status.firstUser ? h('p.auth-sub', 'This account will own this installation. Registration closes afterwards unless ALLOW_REGISTRATION is enabled on the server.') : h('p.auth-sub', 'Your bookmarks, contacts, notes and documents in one place.'),
    field('Username', username, mode === 'register' ? '3–32 letters, numbers, dot, dash or underscore' : null),
    mode === 'register' ? field('Display name', displayName) : null,
    field('Password', password, mode === 'register' ? 'At least 8 characters' : null),
    error,
    submit);
    card.append(form);
    if (status.registrationOpen && !status.firstUser) {
      card.append(h('p.auth-switch', mode === 'login' ? 'No account yet? ' : 'Already have an account? ',
        h('button.link-btn', { type: 'button', onclick: () => { mode = mode === 'login' ? 'register' : 'login'; render(); } },
          mode === 'login' ? 'Create one' : 'Sign in')));
    }
    setTimeout(() => username.focus(), 0);
  };
  render();
}
