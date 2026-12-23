import { expect, test } from "@playwright/test";

test("a renter can ask facts before requesting a viewing and giving contact details", async ({ page }) => {
  await page.goto("/demo?track=pro&preset=real_estate");
  const input = page.getByRole("textbox", { name: "Client message" });
  const ask = async (text: string) => {
    await input.fill(text);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  };
  await ask("Nheb nekri S+2 fi La Marsa, budget max 1500 DT.");
  const feed = page.locator('[aria-live="polite"]').filter({hasText:"Bonjour ! Quel appartement"});
  await expect(feed).toContainText("Ma famech bel budget hedha");
  await expect(feed).not.toContainText("1850DT");
  await page.getByRole("button", { name: "Reset", exact:true }).click();
  await ask("Salem, el S+2 fi La Marsa fih parking?");
  await expect(feed).toContainText("Ey, fih parking.");
  await expect(feed).not.toContainText(/visite|numrouk/);
  await ask("W najem nchoufou ghodwa?");
  await expect(feed).toContainText("visite");
  await expect(feed).not.toContainText("numrouk");
  await ask("14h");
  await ask("Esmi Sarra, 22 000 000");
  await expect(feed).toContainText("MR-21");
  await page.getByRole("button", { name: "Je confirme" }).click();
  await expect(page.getByRole("heading", { name: "Awaiting agent approval" })).toBeVisible();
  await page.getByRole("button", { name: "Approve demo viewing" }).click();
  await expect(page.getByRole("heading", { name: "Viewing booked" })).toBeVisible();
});
