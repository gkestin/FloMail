import type { CapacitorConfig } from '@capacitor/cli';

/**
 * FloMail iOS shell.
 *
 * The native app does not bundle the web build: it loads the deployed site
 * (`server.url`) inside a WKWebView, so every web deploy updates the app
 * without an App Store release. `webDir` is required by the CLI but unused.
 *
 * Point CAP_SERVER_URL at a dev server (https tunnel or http://<lan-ip>:3000)
 * to test a local build on a device — see docs/runbook/ios.md.
 */
const serverUrl = process.env.CAP_SERVER_URL || 'https://flomail-n6a6ot4xyq-uc.a.run.app';

const config: CapacitorConfig = {
  appId: 'com.flomail.app',
  appName: 'FloMail',
  webDir: 'public',
  server: {
    url: serverUrl,
    // Only allow plain http when explicitly pointed at a local dev server.
    cleartext: serverUrl.startsWith('http://'),
  },
  ios: {
    contentInset: 'automatic',
    allowsLinkPreview: false,
  },
};

export default config;
