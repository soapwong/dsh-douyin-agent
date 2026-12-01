import fs from 'node:fs';
import path from 'node:path';

export interface DetectedBrowser {
  executablePath: string;
  brand: 'edge' | 'chrome' | 'chromium' | 'custom';
}

function candidatePaths(): Array<{ executablePath: string; brand: DetectedBrowser['brand'] }> {
  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA || '';
    return [
      { executablePath: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), brand: 'edge' },
      { executablePath: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), brand: 'edge' },
      { executablePath: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), brand: 'chrome' },
      { executablePath: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), brand: 'chrome' },
      ...(local
        ? [
            { executablePath: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), brand: 'edge' as const },
            { executablePath: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), brand: 'chrome' as const },
          ]
        : []),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      { executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', brand: 'edge' },
      { executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', brand: 'chrome' },
      { executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium', brand: 'chromium' },
    ];
  }
  return [
    { executablePath: '/usr/bin/microsoft-edge', brand: 'edge' },
    { executablePath: '/usr/bin/google-chrome', brand: 'chrome' },
    { executablePath: '/usr/bin/chromium', brand: 'chromium' },
    { executablePath: '/usr/bin/chromium-browser', brand: 'chromium' },
  ];
}

export function detectBrowserExecutable(preferredPath?: string): DetectedBrowser | null {
  const trimmed = preferredPath?.trim();
  if (trimmed) {
    return fs.existsSync(trimmed) ? { executablePath: trimmed, brand: 'custom' } : null;
  }
  for (const candidate of candidatePaths()) {
    if (candidate.executablePath && fs.existsSync(candidate.executablePath)) {
      return candidate;
    }
  }
  return null;
}
