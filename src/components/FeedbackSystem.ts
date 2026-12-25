import { createContext, useContext } from 'react';

interface FeedbackContextValue {
  isBusy: boolean;
  runWithMask: <T>(
    options: {
      loadingTitle: string;
      loadingSubtitle?: string;
      successTitle?: string;
      successMessage?: string | ((result: T) => string);
      successDetails?: string | ((result: T) => string | undefined);
      errorTitle?: string;
      showSuccessDialog?: boolean;
    },
    fn: () => Promise<T>
  ) => Promise<T | undefined>;
  showErrorModal: (title: string, message: string, details?: string) => void;
  showSuccessModal: (title: string, message: string, details?: string) => void;
}

export const FeedbackContext = createContext<FeedbackContextValue | null>(null);

export const useFeedback = (): FeedbackContextValue => {
  const ctx = useContext(FeedbackContext);
  if (!ctx) {
    throw new Error('useFeedback must be used within a FeedbackProvider');
  }
  return ctx;
};
