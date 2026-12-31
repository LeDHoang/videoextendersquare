import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import { ToastProvider } from './components/ui/Toast.jsx';
import { AuthProvider } from './hooks/AuthContext.jsx';
import { WalletProvider } from './hooks/WalletContext.jsx';
import { LanguageProvider, startLanguage } from './i18n/index.jsx';
import { recordVisit } from './utils/visit.js';
import './styles/tokens.css';
import './styles/global.css';
import './styles/editorial.css';
import './styles/upload-media.css';
import './styles/i18n.css';

// Before the router can redirect away from the ad link's query.
recordVisit();
// The viewer's picked language, else their device's, on <html lang> before the first paint.
startLanguage();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <LanguageProvider>
      <AuthProvider>
        <WalletProvider>
          <ToastProvider>
            <App />
          </ToastProvider>
        </WalletProvider>
      </AuthProvider>
      </LanguageProvider>
    </BrowserRouter>
  </React.StrictMode>,
);