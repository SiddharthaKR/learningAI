import { modelCatalog, reloadOfficeModels, withOfficeUser } from "@/src/server";

export const dynamic = "force-dynamic";

async function POSTImpl() {
  await reloadOfficeModels();
  return Response.json(modelCatalog());
}

export const POST = withOfficeUser(POSTImpl);
