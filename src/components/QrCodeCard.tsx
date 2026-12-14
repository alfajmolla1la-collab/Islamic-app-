import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Download } from 'lucide-react';

interface QrCodeCardProps {
  url: string;
  fileName: string;
}

export function QrCodeCard({ url, fileName }: QrCodeCardProps) {
  const [dataUrl, setDataUrl] = useState<string>('');
  const [error, setError] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    setError(false);

    QRCode.toDataURL(url, {
      width: 240,
      margin: 2,
      color: {
        dark: '#0A0D0C',
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    })
      .then((generated) => {
        if (active) setDataUrl(generated);
      })
      .catch(() => {
        if (active) setError(true);
      });

    return () => {
      active = false;
    };
  }, [url]);

  const handleSaveQr = () => {
    if (!dataUrl) return;
    const link = document.createElement('a');
    const baseName = fileName.replace(/\.apk$/i, '');
    link.href = dataUrl;
    link.download = `${baseName}-qr.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="flex flex-col items-center gap-3 shrink-0">
      <div className="w-36 h-36 sm:w-40 sm:h-40 rounded-2xl bg-white p-2.5 flex items-center justify-center shadow-sm">
        {error ? (
          <span className="text-xs text-slate-600 text-center px-2">QR unavailable</span>
        ) : dataUrl ? (
          <img
            src={dataUrl}
            alt={`QR code to download ${fileName}`}
            referrerPolicy="no-referrer"
            className="w-full h-full object-contain rounded-lg"
          />
        ) : (
          <div className="w-full h-full rounded-lg bg-slate-100" aria-label="Generating QR code" />
        )}
      </div>

      <button
        type="button"
        onClick={handleSaveQr}
        disabled={!dataUrl}
        className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 py-2 text-xs font-medium text-[#A2B3AA] hover:text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
      >
        <Download className="w-3.5 h-3.5" aria-hidden="true" />
        Save QR PNG
      </button>
    </div>
  );
}
