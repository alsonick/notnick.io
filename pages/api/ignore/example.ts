import type { NextApiRequest, NextApiResponse } from "next";

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");

  return res.status(200).json({
    success: true,
    data: {
      team: [
        {
          name: "Nicholas",
        },
        {
          name: "Oliver",
        },
        {
          name: "Sam",
        },
        {
          name: "Thanushan",
        },
        {
          name: "Harry",
        },
      ],
    },
  });
}
