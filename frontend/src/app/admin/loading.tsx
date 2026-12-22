import Skeleton from "@/components/ui/Skeleton";

export default function AdminLoading() {
  return (
    <div className="max-w-6xl mx-auto px-4 py-12" role="status" aria-label="Loading admin">
      <Skeleton height="2.5rem" width="12rem" className="mb-8" />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <Skeleton height="20rem" className="rounded-2xl" />
        <Skeleton height="20rem" className="rounded-2xl" />
      </div>
    </div>
  );
}
