import React, { useState } from 'react';
import { Download, Share, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  className?: string;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ className = '' }) => {
  const { canInstall, isInstalled, isIosSafari, install } = usePWAInstall();
  const [showIosGuide, setShowIosGuide] = useState(false);

  if (isInstalled) return null;
  if (!canInstall && !isIosSafari) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (canInstall) {
            void install();
          } else {
            setShowIosGuide(true);
          }
        }}
        className={`inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-lg text-sm font-medium bg-teal-700 text-white hover:bg-teal-800 transition-colors ${className}`}
      >
        {canInstall ? <Download className="w-4 h-4" /> : <Share className="w-4 h-4" />}
        <span>Install App</span>
      </button>

      {showIosGuide && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Install Teacher's Suite on iOS"
        >
          <div className="bg-white text-slate-900 rounded-xl border border-slate-200 max-w-md w-full p-5 shadow-xl">
            <div className="flex items-center justify-between gap-3 mb-3">
              <h3 className="text-base font-semibold text-slate-900">Install Teacher&apos;s Suite</h3>
              <button
                type="button"
                onClick={() => setShowIosGuide(false)}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100"
                aria-label="Close install instructions"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-sm text-slate-600 leading-relaxed mb-3">
              Add Teacher&apos;s Suite directly to your home screen for full-screen mobile and tablet access:
            </p>
            <ol className="text-sm text-slate-700 space-y-2 list-decimal pl-5 mb-4">
              <li>Tap the Safari <strong>Share</strong> icon in the toolbar.</li>
              <li>Scroll and select <strong>Add to Home Screen</strong>.</li>
              <li>Tap <strong>Add</strong> to launch Teacher&apos;s Suite as an independent app.</li>
            </ol>
            <button
              type="button"
              onClick={() => setShowIosGuide(false)}
              className="w-full min-h-[44px] rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
};
