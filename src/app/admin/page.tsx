import { AdminClient } from "./admin-client";

export const metadata = {
  title: "Platform Admin — Wassalha",
  description: "Monitor Wassalha user accounts, AI API usage and costs, and manage account status.",
};

export default function AdminPage() {
  return <AdminClient />;
}
