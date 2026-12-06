import { AlertTriangle, RefreshCw } from 'lucide-react';

interface MongoStatusBannerProps {
  mongoConnected: boolean;
  mongoError: string | null;
  retrying: boolean;
  onRetry: () => void;
}

export function MongoStatusBanner({
  mongoConnected,
  mongoError,
  retrying,
  onRetry,
}: MongoStatusBannerProps) {
  if (mongoConnected) return null;

  return (
    <div
      role="alert"
      data-testid="mongo-offline-banner"
      className="bg-red-50 border border-red-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4"
    >
      <div className="flex items-start gap-3 min-w-0">
        <AlertTriangle
          className="w-5 h-5 text-red-700 shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="space-y-1.5 min-w-0">
          <h2 className="text-sm font-semibold text-red-900">
            MongoDB Connection Required
          </h2>
          <p className="text-xs text-red-800 leading-relaxed break-words">
            {mongoError ||
              'Could not reach MongoDB. This app stores all appointments, doctors, and follow-ups exclusively in MongoDB with no silent file or in-memory fallback.'}
          </p>
          <p className="text-xs text-red-800/90 leading-relaxed">
            Start local MongoDB (for example{' '}
            <code className="font-mono bg-red-100/80 px-1.5 py-0.5 rounded">
              docker run -d --name clinicvoice-mongo -p 27017:27017 mongo:7
            </code>{' '}
            or set <code className="font-mono">MONGODB_URI</code> in{' '}
            <code className="font-mono">.env</code>) and click Retry Connection.
          </p>
        </div>
      </div>

      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 disabled:bg-red-400 rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
      >
        <RefreshCw
          className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`}
          aria-hidden="true"
        />
        <span>{retrying ? 'Retrying...' : 'Retry Connection'}</span>
      </button>
    </div>
  );
}
