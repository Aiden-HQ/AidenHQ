// Agents › Modules, Library, Hire and the module pages in the sidebar, on the kernel's Board API.
import { kernel, type C, type Of } from "./kernel";

export type PageRow = Of<typeof C.PageRow>;

export const modulesApi = {
  pages: () => kernel.get<Of<typeof C.PagesList>>("/api/pages"),
};
