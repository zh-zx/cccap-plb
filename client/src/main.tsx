import { createRoot } from 'react-dom/client';
import App from './App';
import { apply } from './theme';
import './styles/theme.css';

apply();
createRoot(document.getElementById('root')!).render(<App />);
