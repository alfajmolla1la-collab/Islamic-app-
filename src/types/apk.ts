export interface ApkItem {
  id: string;
  fileName: string;
  size: number;
  sha256: string;
  uploadedAt: string;
  downloads: number;
  version: string | null;
  notes: string | null;
  downloadUrl: string;
}

export interface AuthStatus {
  configured: boolean;
  needsSetup: boolean;
  authenticated: boolean;
}
