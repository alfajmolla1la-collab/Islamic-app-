export interface ApkItem {
  id: string;
  appName: string | null;
  fileName: string;
  size: number;
  sha256: string;
  uploadedAt: string;
  downloads: number;
  version: string | null;
  notes: string | null;
  isPublic: boolean;
  logoUrl: string | null;
  downloadUrl: string;
}

export interface AuthStatus {
  configured: boolean;
  needsSetup: boolean;
  authenticated: boolean;
}
