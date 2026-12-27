import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
const invoke = vi.fn().mockResolvedValue({ data: { ok: true }, error: null });
const rows: Record<string, unknown[]> = { edu_audio_books: [{ book_id: "cgm-a1", title: "Complete German Mastery A1", language: "de" }] };
const chain = (t: string) => {
  const q: Record<string, unknown> = {};
  const self = () => q;
  for (const m of ["select", "eq", "in", "is", "order", "limit"]) q[m] = vi.fn(self);
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows[t] ?? [], error: null }).then(res);
  return q;
};
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: (t: string) => chain(t), functions: { invoke: (...a: unknown[]) => invoke(...a) } } }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn() }));
import AdminAudioStudio from "@/pages/AdminAudioStudio";

describe("AdminAudioStudio", () => {
  it("lists books from the admin-readable tables and never writes on load", async () => {
    render(<AdminAudioStudio />);
    await waitFor(() => expect(screen.getByText("Complete German Mastery A1")).toBeTruthy());
    expect(screen.getByText("Audio Production Studio")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });
  it("states that nothing is approved automatically", () => {
    render(<AdminAudioStudio />);
    expect(screen.getAllByText(/No recording is approved automatically/).length).toBeGreaterThan(0);
  });
});
