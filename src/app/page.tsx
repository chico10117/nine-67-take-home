import { AppShell } from "@/components/AppShell";
import { MorningCockpit } from "@/components/MorningCockpit";
import { getInventoryList, getSnapshotSummary } from "@/lib/data-source";

export default async function HomePage() {
  const [snapshot, initialList] = await Promise.all([getSnapshotSummary(), getInventoryList({ page: 1, pageSize: 25 })]);
  return (
    <AppShell>
      <MorningCockpit snapshot={snapshot} initialList={initialList} />
    </AppShell>
  );
}
