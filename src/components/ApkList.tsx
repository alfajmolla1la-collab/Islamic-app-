import { useState } from 'react';
import { Download, QrCode, Search, Trash2 } from 'lucide-react';
import type { ApkItem } from '../types/apk';
import { formatBytes, formatUploadDate } from '../utils/format';

interface ApkListProps {
  apks: ApkItem[];
  selectedId: string | null;
  isAdmin: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
}

export function ApkList({
  apks,
  selectedId,
  isAdmin,
  onSelect,
  onDelete,
}: ApkListProps) {
  const [query, setQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery
    ? apks.filter(
        (item) =>
          item.fileName.toLowerCase().includes(normalizedQuery) ||
          (item.version && item.version.toLowerCase().includes(normalizedQuery)),
      )
    : apks;

  const handleConfirmDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await onDelete(id);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  return (
    <section
      id="builds"
      aria-labelledby="builds-heading"
      className="rounded-2xl bg-[#121715] border border-[#222B27] overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-[#222B27] flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="builds-heading" className="text-base font-semibold text-[#F2F7F4]">
            Uploaded APKs
          </h2>
          <p className="text-xs text-[#8FA197] font-mono-tabular mt-0.5">
            {apks.length} {apks.length === 1 ? 'package' : 'packages'} available
          </p>
        </div>

        {apks.length > 2 && (
          <div className="relative w-full sm:w-48">
            <Search
              className="w-4 h-4 text-[#6E8076] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter builds..."
              aria-label="Filter uploaded APKs"
              className="w-full min-h-[40px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none pl-9 pr-3 text-xs text-[#F2F7F4] placeholder-[#5F7067]"
            />
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="px-5 py-10 text-center text-sm text-[#8FA197]">
          {apks.length === 0
            ? 'Uploaded APK files will appear here for testing and distribution.'
            : 'No APK files match your filter.'}
        </div>
      ) : (
        <ul className="divide-y divide-[#1E2622]">
          {filtered.map((item) => {
            const isSelected = item.id === selectedId;
            const isConfirming = confirmDeleteId === item.id;
            const isDeleting = deletingId === item.id;

            return (
              <li
                key={item.id}
                className={`px-5 py-4 transition-colors ${
                  isSelected ? 'bg-[#17201C]' : 'hover:bg-[#151C19]'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onSelect(item.id)}
                    className="text-left min-w-0 flex-1 min-h-[44px] flex flex-col justify-center cursor-pointer group"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`text-sm font-medium truncate transition-colors ${
                          isSelected
                            ? 'text-[#3DDC84]'
                            : 'text-[#F2F7F4] group-hover:text-[#3DDC84]'
                        }`}
                      >
                        {item.fileName}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#8FA197] font-mono-tabular mt-1">
                      <span>{formatBytes(item.size)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatUploadDate(item.uploadedAt)}</span>
                      {item.version && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{item.version}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>
                        {item.downloads} {item.downloads === 1 ? 'dl' : 'dls'}
                      </span>
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isConfirming ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleConfirmDelete(item.id)}
                          disabled={isDeleting}
                          className="min-h-[44px] px-3 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                        >
                          {isDeleting ? 'Deleting...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          disabled={isDeleting}
                          className="min-h-[44px] px-3 py-2 rounded-xl bg-[#1B231F] text-[#A2B3AA] hover:text-[#F2F7F4] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => onSelect(item.id)}
                          aria-label={`Show link and QR code for ${item.fileName}`}
                          className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-[#1F2D26] text-[#3DDC84]'
                              : 'text-[#8FA197] hover:text-[#F2F7F4] hover:bg-[#1C2420]'
                          }`}
                        >
                          <QrCode className="w-4 h-4" aria-hidden="true" />
                        </button>

                        <a
                          href={item.downloadUrl}
                          download={item.fileName}
                          aria-label={`Download ${item.fileName}`}
                          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-[#3DDC84] hover:bg-[#1B2B22] transition-colors"
                        >
                          <Download className="w-4 h-4" aria-hidden="true" />
                        </a>

                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(item.id)}
                            aria-label={`Delete ${item.fileName}`}
                            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-[#8FA197] hover:text-red-400 hover:bg-red-950/40 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
