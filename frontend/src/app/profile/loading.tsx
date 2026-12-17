import Skeleton from "@/components/ui/Skeleton";

export default function ProfileLoading() {
  return (
    <div className="max-w-5xl mx-auto px-4 py-12" role="status" aria-label="Loading profile">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <Skeleton height="18rem" className="rounded-2xl" />
        <div className="md:col-span-2 space-y-4">
          <Skeleton height="8rem" className="rounded-2xl" />
          <Skeleton height="12rem" className="rounded-2xl" />
        </div>
      </div>
    </div>
  );
}
