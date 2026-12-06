import '../styles/app.css';
import { render } from 'preact';
import { App } from './app.js';
import { applyTheme, readTheme } from './theme.js';

applyTheme(readTheme());
const root = document.getElementById('app');
if (root) {
  root.textContent = '';
  render(<App />, root);
}
