// Shared browser-test navigation for desktop sidebars and the phone history drawer.
async function openAiAccount(page) {
  const trigger = page.getByRole("button", {
    name: "账号与额度",
    exact: true,
  });
  if (!(await trigger.isVisible())) {
    await page
      .getByRole("button", { name: "打开会话列表", exact: true })
      .click();
    await page.getByRole("dialog", { name: "会话列表", exact: true }).waitFor();
  }
  await trigger.click();
}

module.exports = { openAiAccount };
