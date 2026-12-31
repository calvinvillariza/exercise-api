/** What our API returns for a Lead. Email and phone are left out on purpose:
 * the endpoint is public. */
export type Lead = {
  id: string;
  name: string;
  company: string;
  status: string;
};
