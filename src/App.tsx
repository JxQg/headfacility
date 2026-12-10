import React from "react";
import { AppProvider, useApp } from "@/context/AppContext";
import { AppShell } from "@/components/Layout/AppShell";
import { InboundPage } from "@/pages/InboundPage";
import { OutboundPage } from "@/pages/OutboundPage";
import { ProfilesPage } from "@/pages/ProfilesPage";
import { DiagnosticsPage } from "@/pages/DiagnosticsPage";
import { SettingsPage } from "@/pages/SettingsPage";

const PageRouter: React.FC = () => {
  const { page } = useApp();
  switch (page) {
    case "inbound":
      return <InboundPage />;
    case "outbound":
      return <OutboundPage />;
    case "profiles":
      return <ProfilesPage />;
    case "diagnostics":
      return <DiagnosticsPage />;
    case "settings":
      return <SettingsPage />;
  }
};

export const App: React.FC = () => {
  return (
    <AppProvider>
      <AppShell>
        <PageRouter />
      </AppShell>
    </AppProvider>
  );
};

export default App;
