import Skeleton from "@/components/ui/Skeleton";

export default function Loading() {
  return (
    <div className="max-w-6xl mx-auto px-4 py-12" role="status" aria-label="Loading page">
      <Skeleton height="2.5rem" width="12rem" className="mb-6" />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        {Array.from({ length: 6 }).map((_, index) => (
          <Skeleton key={index} height="12rem" className="rounded-2xl" />
        ))}
      </div>
    </div>
  );
}
