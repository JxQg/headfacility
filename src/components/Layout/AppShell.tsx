import React from "react";
import { Sidebar } from "./Sidebar";
import { TopBanner } from "./TopBanner";
import { ToastHost } from "@/components/ui/ToastHost";

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  return (
    <div className="flex h-full w-full overflow-hidden bg-[#F8FAFC] text-[#0F172A] dark:bg-[#0B1120] dark:text-[#F1F5F9]">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBanner />
        <main className="flex-1 overflow-y-auto px-5 py-4">
          <div className="mx-auto max-w-[1240px]">{children}</div>
        </main>
      </div>
      <ToastHost />
    </div>
  );
};
