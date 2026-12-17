import { useNavigate, useRoutes, type NavigateFunction } from "react-router-dom";
import { Suspense, useEffect } from "react";
import routes from "./config";
import { ErrorBoundary } from "../components/ErrorBoundary";

let navigateResolver: (navigate: ReturnType<typeof useNavigate>) => void;

declare global {
  interface Window {
    REACT_APP_NAVIGATE: ReturnType<typeof useNavigate>;
  }
}

export const navigatePromise = new Promise<NavigateFunction>((resolve) => {
  navigateResolver = resolve;
});

export function AppRoutes() {
  const navigate = useNavigate();
  const element = useRoutes(routes);
  
  useEffect(() => {
    if (!window.REACT_APP_NAVIGATE) {
      window.REACT_APP_NAVIGATE = navigate;
      navigateResolver(navigate);
    }
  }, [navigate]);
  
  // P0 : les 27 routes sont en lazy() — sans Suspense, la première
  // navigation suspendait l'arbre entier (écran blanc) ; sans ErrorBoundary,
  // toute erreur de chunk/rendu crashait l'app sans recours.
  return (
    <ErrorBoundary>
      <Suspense
        fallback={
          <div className="min-h-[50vh] flex items-center justify-center" role="status" aria-label="Chargement">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-green-600 border-t-transparent" />
          </div>
        }
      >
        {element}
      </Suspense>
    </ErrorBoundary>
  );
}