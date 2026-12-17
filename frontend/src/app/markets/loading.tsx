import Skeleton from "@/components/ui/Skeleton";

export default function MarketsLoading() {
  return (
    <div className="max-w-6xl mx-auto px-4 py-12" role="status" aria-label="Loading markets">
      <Skeleton height="2.5rem" width="10rem" className="mb-4" />
      <Skeleton height="1.25rem" width="18rem" className="mb-8" />
      <Skeleton height="2.75rem" className="rounded-xl mb-8" />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        {Array.from({ length: 6 }).map((_, index) => (
          <Skeleton key={index} height="16rem" className="rounded-2xl" />
        ))}
      </div>
    </div>
  );
}
