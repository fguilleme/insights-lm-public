import React from 'react';

type ErrorBoundaryState = {
  error: Error | null;
};

export class ErrorBoundary extends React.Component<React.PropsWithChildren, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('React render error caught by ErrorBoundary:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6">
          <div className="max-w-xl rounded-lg border border-red-200 bg-red-50 p-5 shadow-sm">
            <h1 className="text-lg font-semibold text-red-800 mb-2">Erreur d'affichage InsightsLM</h1>
            <p className="text-sm text-red-700 mb-3">
              L'interface a rencontré une erreur React au lieu de rester sur une page blanche.
            </p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-white p-3 text-xs text-red-900">
              {this.state.error.message}
            </pre>
            <button
              className="mt-4 rounded bg-red-700 px-3 py-2 text-sm font-medium text-white hover:bg-red-800"
              onClick={() => window.location.reload()}
            >
              Recharger
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
