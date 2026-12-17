import { Component, type ReactNode } from "react";

type Props = { children: ReactNode };
type State = { error: Error | null };

/**
 * Filet de sécurité racine (P0) : sans lui, toute erreur de rendu ou de
 * chargement de chunk (routes lazy) crashait l'écran entier sans recours.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Erreur d'application :", error);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-[50vh] flex flex-col items-center justify-center gap-4 px-4 text-center">
          <p className="text-lg font-semibold text-gray-900">
            Une erreur est survenue / Something went wrong
          </p>
          <p className="text-sm text-gray-500">
            Veuillez recharger la page. Si le problème persiste, contactez le
            support.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500"
          >
            Recharger / Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
