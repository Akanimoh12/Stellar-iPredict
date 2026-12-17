import Skeleton from "@/components/ui/Skeleton";

export default function MarketLoading() {
  return (
    <div className="max-w-4xl mx-auto px-4 py-12" role="status" aria-label="Loading market">
      <Skeleton height="1.25rem" width="7rem" className="mb-6" />
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div className="lg:col-span-2 space-y-4">
          <Skeleton height="14rem" className="rounded-2xl" />
          <Skeleton height="2rem" width="70%" />
          <Skeleton height="1.5rem" className="rounded-full" />
        </div>
        <Skeleton height="16rem" className="rounded-xl" />
      </div>
    </div>
  );
}
