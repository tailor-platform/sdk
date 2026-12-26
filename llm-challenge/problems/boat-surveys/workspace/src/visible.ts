type Caller = { attributes: { role: string; brokerId?: string | null } } | null;

type Listed = { kind: string; status: string; brokerId: string };

// A broker sees the documents of its own issued surveys, except the surveyors' working papers.
export function maySee(caller: Caller, document: Listed): boolean {
  if (caller?.attributes.role !== "BROKER") return true;
  return (
    document.brokerId === caller.attributes.brokerId &&
    document.status === "ISSUED" &&
    document.kind !== "WORKING"
  );
}
