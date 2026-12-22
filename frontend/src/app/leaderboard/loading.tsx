import Skeleton from "@/components/ui/Skeleton";

export default function LeaderboardLoading() {
  return (
    <div className="max-w-4xl mx-auto px-4 py-12" role="status" aria-label="Loading leaderboard">
      <Skeleton height="2.5rem" width="14rem" className="mb-8" />
      <div className="card space-y-4">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} height="3.25rem" className="rounded-xl" />
        ))}
      </div>
    </div>
  );
}
