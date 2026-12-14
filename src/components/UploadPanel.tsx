import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileArchive,
  Globe,
  ImagePlus,
  Lock,
  Upload,
  X,
} from 'lucide-react';
import type { ApkItem } from '../types/apk';
import { MAX_APK_SIZE_BYTES, formatBytes } from '../utils/format';

interface UploadPanelProps {
  isAuthenticated: boolean;
  needsSetup: boolean;
  token: string | null;
  onRequestUnlock: () => void;
  onSessionExpired: () => void;
  onUploaded: (apk: ApkItem) => void;
}

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB
const MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB

export function UploadPanel({
  isAuthenticated,
  needsSetup,
  token,
  onRequestUnlock,
  onSessionExpired,
  onUploaded,
}: UploadPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const canceledRef = useRef(false);
  const activeUploadIdRef = useRef<string | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string | null>(null);
  const [appName, setAppName] = useState('');
  const [version, setVersion] = useState('');
  const [notes, setNotes] = useState('');
  const [isPublic, setIsPublic] = useState(true);

  const [uploading, setUploading] = useState(false);
  const [statusLabel, setStatusLabel] = useState('Uploading APK...');
  const [progress, setProgress] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [successName, setSuccessName] = useState<string | null>(null);

  useEffect(() => {
    if (!logoFile) {
      setLogoPreviewUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(logoFile);
    setLogoPreviewUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [logoFile]);

  const validateAndSelect = (file: File | undefined) => {
    setError(null);
    setSuccessName(null);
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.apk')) {
      setSelectedFile(null);
      setError('Invalid file type. Only Android .apk packages are accepted.');
      return;
    }

    if (file.size === 0) {
      setSelectedFile(null);
      setError('The selected .apk file is empty.');
      return;
    }

    if (file.size > MAX_APK_SIZE_BYTES) {
      setSelectedFile(null);
      setError(`File size (${formatBytes(file.size)}) exceeds the 200 MB limit.`);
      return;
    }

    setSelectedFile(file);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    validateAndSelect(e.target.files?.[0]);
    e.target.value = '';
  };

  const handleLogoChange = (e: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.type)) {
      setError('App logo must be a PNG, JPG, or WebP image.');
      return;
    }

    if (file.size > MAX_LOGO_SIZE_BYTES) {
      setError('App logo must be smaller than 2 MB.');
      return;
    }

    setLogoFile(file);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isAuthenticated || uploading) return;
    setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (!isAuthenticated || uploading) return;
    validateAndSelect(e.dataTransfer.files?.[0]);
  };

  const handleCancelUpload = () => {
    canceledRef.current = true;
    if (xhrRef.current) {
      xhrRef.current.abort();
      xhrRef.current = null;
    }
    const uploadId = activeUploadIdRef.current;
    activeUploadIdRef.current = null;
    if (uploadId && token) {
      fetch(`/api/apks/upload/${encodeURIComponent(uploadId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    setUploading(false);
    setProgress(0);
    setUploadedBytes(0);
    setTotalBytes(0);
    setError('Upload canceled.');
  };

  const uploadSingleChunk = (
    uploadId: string,
    index: number,
    blob: Blob,
    authToken: string,
    completedBytesBeforeChunk: number,
    fileTotalSize: number,
  ): Promise<void> => {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhrRef.current = xhr;

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const currentUploaded = Math.min(
            fileTotalSize,
            completedBytesBeforeChunk + event.loaded,
          );
          const pct = Math.min(99, Math.round((currentUploaded / fileTotalSize) * 100));
          setUploadedBytes(currentUploaded);
          setProgress(pct);
        }
      };

      xhr.onload = () => {
        xhrRef.current = null;
        if (xhr.status === 401) {
          reject(new Error('SESSION_EXPIRED'));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        try {
          const parsed = JSON.parse(xhr.responseText) as { error?: string };
          reject(new Error(parsed.error || `Chunk upload failed (HTTP ${xhr.status}).`));
        } catch {
          reject(new Error(`Chunk upload failed (HTTP ${xhr.status}).`));
        }
      };

      xhr.onerror = () => {
        xhrRef.current = null;
        reject(new Error('NETWORK_ERROR'));
      };

      xhr.onabort = () => {
        xhrRef.current = null;
        reject(new Error('ABORTED'));
      };

      xhr.open('PUT', `/api/apks/upload/${encodeURIComponent(uploadId)}/chunk/${index}`);
      xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.send(blob);
    });
  };

  const handleUpload = async () => {
    if (!selectedFile || !token || uploading) return;

    canceledRef.current = false;
    setError(null);
    setSuccessName(null);
    setUploading(true);
    setStatusLabel('Preparing upload...');
    setProgress(0);
    setUploadedBytes(0);
    setTotalBytes(selectedFile.size);

    try {
      const totalChunks = Math.ceil(selectedFile.size / DEFAULT_CHUNK_SIZE);
      const initRes = await fetch('/api/apks/upload/init', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          appName: appName.trim() || undefined,
          fileName: selectedFile.name,
          size: selectedFile.size,
          totalChunks,
          version: version.trim() || undefined,
          notes: notes.trim() || undefined,
          isPublic,
        }),
      });

      if (initRes.status === 401) {
        setUploading(false);
        setError('Admin session expired. Please unlock again.');
        onSessionExpired();
        return;
      }

      const initData = (await initRes.json().catch(() => ({}))) as {
        uploadId?: string;
        chunkSize?: number;
        error?: string;
      };

      if (!initRes.ok || !initData.uploadId) {
        throw new Error(initData.error || `Failed to start upload (HTTP ${initRes.status}).`);
      }

      const uploadId = initData.uploadId;
      const chunkSize = initData.chunkSize || DEFAULT_CHUNK_SIZE;
      activeUploadIdRef.current = uploadId;

      setStatusLabel('Uploading APK...');
      let completedBytes = 0;

      for (let index = 0; index < totalChunks; index++) {
        if (canceledRef.current) return;

        const start = index * chunkSize;
        const end = Math.min(selectedFile.size, start + chunkSize);
        const chunkBlob = selectedFile.slice(start, end);

        let attempt = 0;
        while (true) {
          try {
            await uploadSingleChunk(
              uploadId,
              index,
              chunkBlob,
              token,
              completedBytes,
              selectedFile.size,
            );
            break;
          } catch (err) {
            if (canceledRef.current) return;
            const msg = err instanceof Error ? err.message : '';
            if (msg === 'SESSION_EXPIRED') {
              throw err;
            }
            if (msg === 'ABORTED') return;
            attempt += 1;
            if (attempt >= 3 || msg !== 'NETWORK_ERROR') {
              throw new Error(
                msg === 'NETWORK_ERROR'
                  ? 'Network connection interrupted during upload. Please try again.'
                  : msg,
              );
            }
            await new Promise((r) => window.setTimeout(r, 800 * attempt));
          }
        }

        completedBytes = end;
        setUploadedBytes(completedBytes);
        setProgress(Math.min(99, Math.round((completedBytes / selectedFile.size) * 100)));
      }

      if (canceledRef.current) return;

      setStatusLabel('Verifying APK package...');
      const completeRes = await fetch(
        `/api/apks/upload/${encodeURIComponent(uploadId)}/complete`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      );

      activeUploadIdRef.current = null;

      if (completeRes.status === 401) {
        setUploading(false);
        setError('Admin session expired. Please unlock again.');
        onSessionExpired();
        return;
      }

      const completeData = (await completeRes.json().catch(() => ({}))) as {
        apk?: ApkItem;
        error?: string;
      };

      if (!completeRes.ok || !completeData.apk) {
        throw new Error(completeData.error || `Failed to verify APK (HTTP ${completeRes.status}).`);
      }

      let finalApk = completeData.apk;

      if (logoFile) {
        setStatusLabel('Saving app logo...');
        const logoForm = new FormData();
        logoForm.append('logo', logoFile);
        const logoRes = await fetch(`/api/apks/${encodeURIComponent(finalApk.id)}/logo`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: logoForm,
        });
        if (logoRes.ok) {
          const logoData = (await logoRes.json().catch(() => ({}))) as { apk?: ApkItem };
          if (logoData.apk) finalApk = logoData.apk;
        }
      }

      setUploading(false);
      setSelectedFile(null);
      setLogoFile(null);
      setAppName('');
      setVersion('');
      setNotes('');
      setIsPublic(true);
      setProgress(100);
      setSuccessName(finalApk.appName || finalApk.fileName);
      onUploaded(finalApk);
    } catch (err) {
      if (canceledRef.current) return;
      const uploadId = activeUploadIdRef.current;
      activeUploadIdRef.current = null;
      if (uploadId && token) {
        fetch(`/api/apks/upload/${encodeURIComponent(uploadId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }

      setUploading(false);
      const message = err instanceof Error ? err.message : 'Upload failed.';
      if (message === 'SESSION_EXPIRED') {
        setError('Admin session expired. Please unlock again.');
        onSessionExpired();
      } else {
        setError(message);
      }
    }
  };

  return (
    <section
      id="upload"
      aria-labelledby="upload-heading"
      className="rounded-2xl bg-[#121715] border border-[#222B27] p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h2 id="upload-heading" className="text-lg font-semibold text-[#F2F7F4]">
            Upload Android APK
          </h2>
          <p className="text-xs text-[#8FA197] mt-0.5">
            Accepts .apk packages up to 200 MB
          </p>
        </div>

        {!isAuthenticated && (
          <button
            type="button"
            onClick={onRequestUnlock}
            className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#1A241F] hover:bg-[#223029] border border-[#2D3D34] text-sm font-medium text-[#3DDC84] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Lock className="w-4 h-4" aria-hidden="true" />
            {needsSetup ? 'Set Admin Password' : 'Unlock to Upload'}
          </button>
        )}
      </div>

      {!isAuthenticated ? (
        <div className="rounded-xl bg-[#0D110F] border border-[#1E2622] px-4 py-5 text-sm text-[#9FB0A7]">
          Visitors can download any public build above. Admin password verification is required to publish, update, or remove APK files.
        </div>
      ) : (
        <div className="space-y-4">
          <div
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`rounded-2xl border-2 border-dashed transition-colors p-6 text-center ${
              isDragging
                ? 'border-[#3DDC84] bg-[#3DDC84]/10'
                : 'border-[#2B3731] bg-[#0D110F] hover:border-[#3A4A42]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              onChange={handleFileChange}
              disabled={uploading}
              className="sr-only"
              id="apk-file-input"
            />

            {selectedFile ? (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-4 text-left">
                <div className="flex items-center gap-3 min-w-0 w-full">
                  <div className="w-11 h-11 rounded-xl bg-[#1A241F] text-[#3DDC84] flex items-center justify-center shrink-0">
                    <FileArchive className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-[#F2F7F4] truncate">
                      {selectedFile.name}
                    </p>
                    <p className="text-xs text-[#8FA197] font-mono-tabular mt-0.5">
                      {formatBytes(selectedFile.size)} · Ready to upload
                    </p>
                  </div>
                </div>

                {!uploading && (
                  <button
                    type="button"
                    onClick={() => setSelectedFile(null)}
                    aria-label="Clear selected file"
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-[#8FA197] hover:text-[#F2F7F4] hover:bg-[#19201D] transition-colors shrink-0 cursor-pointer"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <div className="w-12 h-12 rounded-2xl bg-[#16201B] border border-[#24332B] flex items-center justify-center text-[#3DDC84]">
                  <Upload className="w-5 h-5" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-medium text-[#F2F7F4]">
                    Drag and drop your .apk file here
                  </p>
                  <p className="text-xs text-[#8FA197] mt-1">
                    Or browse from your device storage
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-[#1A241F] hover:bg-[#23312A] border border-[#2C3C33] text-sm font-medium text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Choose File
                </button>
              </div>
            )}
          </div>

          {selectedFile && !uploading && (
            <div className="space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl bg-[#0D110F] border border-[#1E2622] p-3.5">
                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleLogoChange}
                  className="sr-only"
                  id="apk-logo-input"
                />

                {logoPreviewUrl ? (
                  <img
                    src={logoPreviewUrl}
                    alt="Selected app logo preview"
                    className="w-12 h-12 rounded-xl object-cover border border-[#28362F] shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-xl bg-[#16201B] border border-[#24332B] flex items-center justify-center text-[#8FA197] shrink-0">
                    <ImagePlus className="w-5 h-5" aria-hidden="true" />
                  </div>
                )}

                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-[#F2F7F4] truncate">
                    {logoFile ? logoFile.name : 'App Logo (optional)'}
                  </p>
                  <p className="text-xs text-[#8FA197] mt-0.5">
                    PNG, JPG, or WebP icon up to 2 MB
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => logoInputRef.current?.click()}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#1A241F] hover:bg-[#23312A] border border-[#2C3C33] text-xs font-medium text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {logoFile ? 'Change Logo' : 'Add Logo'}
                  </button>
                  {logoFile && (
                    <button
                      type="button"
                      onClick={() => setLogoFile(null)}
                      aria-label="Remove selected logo"
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-[#8FA197] hover:text-[#F2F7F4] hover:bg-[#19201D] transition-colors cursor-pointer"
                    >
                      <X className="w-4 h-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="apk-app-name" className="block text-xs font-medium text-[#A2B3AA] mb-1">
                    App name (optional)
                  </label>
                  <input
                    id="apk-app-name"
                    type="text"
                    maxLength={80}
                    value={appName}
                    onChange={(e) => setAppName(e.target.value)}
                    placeholder="e.g. Alfa Editor Pro"
                    className="w-full min-h-[44px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none px-3.5 text-sm text-[#F2F7F4] placeholder-[#5F7067]"
                  />
                </div>
                <div>
                  <label htmlFor="apk-version" className="block text-xs font-medium text-[#A2B3AA] mb-1">
                    Version label (optional)
                  </label>
                  <input
                    id="apk-version"
                    type="text"
                    maxLength={40}
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    placeholder="e.g. v1.4.2"
                    className="w-full min-h-[44px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none px-3.5 text-sm text-[#F2F7F4] placeholder-[#5F7067]"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="apk-notes" className="block text-xs font-medium text-[#A2B3AA] mb-1">
                  Release note (optional)
                </label>
                <input
                  id="apk-notes"
                  type="text"
                  maxLength={280}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="e.g. Fixed login flow on Android 15"
                  className="w-full min-h-[44px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none px-3.5 text-sm text-[#F2F7F4] placeholder-[#5F7067]"
                />
              </div>

              <label className="flex items-center justify-between gap-4 rounded-xl bg-[#0D110F] border border-[#1E2622] px-4 py-3 cursor-pointer">
                <div className="flex items-center gap-3 min-w-0">
                  <Globe className="w-4 h-4 text-[#3DDC84] shrink-0" aria-hidden="true" />
                  <div>
                    <p className="text-sm font-medium text-[#F2F7F4]">Public download</p>
                    <p className="text-xs text-[#8FA197]">
                      Anyone with the link or visiting this page can download
                    </p>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={isPublic}
                  onChange={(e) => setIsPublic(e.target.checked)}
                  className="w-5 h-5 accent-[#3DDC84] rounded cursor-pointer shrink-0"
                />
              </label>
            </div>
          )}

          {uploading && (
            <div className="rounded-xl bg-[#0D110F] border border-[#222B27] p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="font-medium text-[#F2F7F4]">{statusLabel}</span>
                <span className="font-mono-tabular text-[#3DDC84] font-semibold">
                  {progress}% · {formatBytes(uploadedBytes)} / {formatBytes(totalBytes)}
                </span>
              </div>
              <div
                className="w-full h-2.5 rounded-full bg-[#1C2420] overflow-hidden"
                role="progressbar"
                aria-valuenow={progress}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full bg-[#3DDC84] transition-all duration-150 ease-out"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleCancelUpload}
                  className="min-h-[44px] px-3 py-1.5 text-xs font-medium text-[#A2B3AA] hover:text-red-300 transition-colors cursor-pointer"
                >
                  Cancel upload
                </button>
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl bg-red-950/50 border border-red-800/60 px-3.5 py-3 text-xs text-red-200"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {successName && !uploading && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-xl bg-[#10261A] border border-[#235238] px-3.5 py-3 text-xs text-[#9BE8BC]"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#3DDC84]" aria-hidden="true" />
              <span>Uploaded {successName}. Share link and QR code are ready above.</span>
            </div>
          )}

          {selectedFile && !uploading && (
            <div className="flex items-center justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium text-[#A2B3AA] hover:text-[#F2F7F4] hover:bg-[#19201D] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Replace File
              </button>
              <button
                type="button"
                onClick={handleUpload}
                className="inline-flex items-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-[#3DDC84] hover:bg-[#32C875] text-[#052E16] text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-4 h-4" aria-hidden="true" />
                Upload APK
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
