import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";

import { useProposalManagerQuery } from "./useProposalManager";

export default function useRolloverCheck(chainId: number) {
  const { t } = useTranslation();
  const { proposalManager, refetch } = useProposalManagerQuery(chainId);
  const checkingRef = useRef(false);
  const generationRef = useRef(0);
  const [checking, setChecking] = useState(false);
  const cancel = useCallback(() => {
    generationRef.current += 1;
    checkingRef.current = false;
    setChecking(false);
  }, []);
  useEffect(() => cancel, [cancel]);
  const check = async () => {
    let manager = proposalManager;
    if (manager === undefined) {
      if (checkingRef.current) return false;
      const generation = generationRef.current;
      checkingRef.current = true;
      setChecking(true);
      try {
        manager = await refetch();
      } finally {
        if (generation === generationRef.current) {
          checkingRef.current = false;
          setChecking(false);
        }
      }
      if (generation !== generationRef.current) return false;
    }
    if (manager) return true;
    toast.error(manager === null ? t("Upgrade account to rollover") : t("An error occurred. Please try again later."), {
      duration: 1000,
    });
    return false;
  };
  return { checking, check, cancel };
}
