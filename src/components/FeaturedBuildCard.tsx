import { useState } from 'react';
import { Check, Copy, Download, Link2 } from 'lucide-react';
import type { ApkItem } from '../types/apk';
import {
  buildDirectDownloadLink,
  buildShareLink,
  formatBytes,
  formatUploadDateTime,
} from '../utils/format';
import { AndroidIcon } from './AndroidIcon';
import { QrCodeCard } from './QrCodeCard';

interface FeaturedBuildCardProps {
  apk: ApkItem | null;
  loading: boolean;
}

export function FeaturedBuildCard({ apk, loading }: FeaturedBuildCardProps) {
  const [copiedMode, setCopiedMode] = useState<'share' | 'direct' | 'sha' | null>(null);

  const copyText = async (text: string, mode: 'share' | 'direct' | 'sha') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      window.setTimeout(() => {
        setCopiedMode((curr) => (curr === mode ? null : curr));
      }, 2200);
    } catch {
      // ignore clipboard denial
    }
  };

  if (loading) {
    return (
      <section className="rounded-2xl bg-[#121715] border border-[#222B27] p-6">
        <div className="h-5 w-36 bg-[#1C2420] rounded mb-3" />
        <div className="h-8 w-3/4 bg-[#1C2420] rounded mb-4" />
        <div className="h-12 w-48 bg-[#1C2420] rounded-xl" />
      </section>
    );
  }

  if (!apk) {
    return (
      <section className="rounded-2xl bg-[#121715] border border-[#222B27] p-6 sm:p-8">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-[#18231D] border border-[#26382E] flex items-center justify-center text-[#3DDC84] shrink-0">
            <AndroidIcon className="w-7 h-7" />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-semibold text-[#F2F7F4] text-balance">
              No APK builds published yet
            </h1>
            <p className="text-sm text-[#8FA197] mt-1 max-w-xl">
              Unlock Admin below to upload your first Android .apk package and generate a shareable download link and QR code.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const shareUrl = buildShareLink(apk.id);
  const directUrl = buildDirectDownloadLink(apk.downloadUrl);

  return (
    <section
      aria-labelledby="featured-apk-title"
      className="rounded-2xl bg-[#121715] border border-[#222B27] p-5 sm:p-7"
    >
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-6">
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-[#3DDC84] mb-1.5">
            Ready for Android install
          </p>

          <h1
            id="featured-apk-title"
            className="text-2xl sm:text-3xl font-bold tracking-tight text-[#F2F7F4] break-words text-balance"
          >
            {apk.fileName}
          </h1>

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[#A2B3AA] mt-2.5 font-mono-tabular">
            <span>{formatBytes(apk.size)}</span>
            <span aria-hidden="true">·</span>
            <span>{formatUploadDateTime(apk.uploadedAt)}</span>
            {apk.version && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#D4E2DA]">{apk.version}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>
              {apk.downloads} {apk.downloads === 1 ? 'download' : 'downloads'}
            </span>
          </div>

          {apk.notes && (
            <p className="text-sm text-[#C8D4CD] mt-3 leading-relaxed max-w-xl">
              {apk.notes}
            </p>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <a
              href={apk.downloadUrl}
              download={apk.fileName}
              className="inline-flex items-center justify-center gap-2 min-h-[48px] px-6 py-3 rounded-xl bg-[#3DDC84] hover:bg-[#32C875] text-[#052E16] text-sm font-bold transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              Download APK
            </a>

            <button
              type="button"
              onClick={() => copyText(shareUrl, 'share')}
              className="inline-flex items-center justify-center gap-2 min-h-[48px] px-4 py-3 rounded-xl bg-[#1A241F] hover:bg-[#23312A] border border-[#2C3C33] text-sm font-medium text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {copiedMode === 'share' ? (
                <>
                  <Check className="w-4 h-4 text-[#3DDC84]" aria-hidden="true" />
                  Copied Link
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4 text-[#A2B3AA]" aria-hidden="true" />
                  Copy Link
                </>
              )}
            </button>
          </div>

          <div className="mt-5 pt-4 border-t border-[#202925] space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-[#8FA197] truncate font-mono-tabular">
                {shareUrl}
              </span>
              <button
                type="button"
                onClick={() => copyText(directUrl, 'direct')}
                className="inline-flex items-center gap-1 min-h-[36px] px-2 text-xs font-medium text-[#8FA197] hover:text-[#3DDC84] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                {copiedMode === 'direct' ? 'Copied Direct URL' : 'Direct .apk URL'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-[#6E8076] font-mono-tabular truncate">
                SHA-256: {apk.sha256.slice(0, 16)}…{apk.sha256.slice(-8)}
              </span>
              <button
                type="button"
                onClick={() => copyText(apk.sha256, 'sha')}
                className="min-h-[36px] px-2 text-xs font-medium text-[#6E8076] hover:text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedMode === 'sha' ? 'Copied Hash' : 'Copy SHA-256'}
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-col items-center md:items-end justify-center pt-2 md:pt-0">
          <QrCodeCard url={shareUrl} fileName={apk.fileName} />
        </div>
      </div>
    </section>
  );
}
