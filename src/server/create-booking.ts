import type { Selectable } from "kysely";
import type {
  AppDatabase,
  BookingTable,
} from "../db";
import { jsonError } from "../errors";

interface CreateBookingBody {
  userId?: unknown;
  slotId?: unknown;
  idempotencyKey?: unknown;
}

type Booking = Selectable<BookingTable>;

type BookingOutcome =
  | {
      kind: "created";
      booking: Booking;
      status: 201;
    }
  | {
      kind: "existing";
      booking: Booking;
      status: 200;
    }
  | {
      kind: "idempotency_key_conflict";
    }
  | {
      kind: "already_booked";
    }
  | {
      kind: "user_not_found";
    }
  | {
      kind: "slot_not_found";
    }
  | {
      kind: "slot_full";
    }

function serializeBooking(row: Booking) {
  return {
    id: row.id,
    userId: row.user_id,
    slotId: row.slot_id,
    status: row.status,
  };
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isSameBookingRequest(
  booking: Booking,
  userId: number,
  slotId: number,
  idempotencyKey: string,
) {
  return (
    booking.user_id === userId &&
    booking.slot_id === slotId &&
    booking.idempotency_key === idempotencyKey
  );
}

async function readBody(request: Request): Promise<CreateBookingBody | null> {
  try {
    return (await request.json()) as CreateBookingBody;
  } catch {
    return null;
  }
}

export async function handleCreateBookingRequest(
  request: Request,
  db: AppDatabase,
): Promise<Response> {
  const body = await readBody(request);
  const { userId, slotId, idempotencyKey } = body ?? {};

  if (
    !isPositiveInteger(userId) ||
    !isPositiveInteger(slotId) ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey.trim().length === 0
  ) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "userId, slotId and idempotencyKey are required",
    );
  }

  const bookingUserId = userId;
  const bookingSlotId = slotId;
  const bookingIdempotencyKey = idempotencyKey;

  try {
    const outcome: BookingOutcome = await db.transaction().execute(
      async (transaction) => {
        const existingByKey = await transaction
          .selectFrom("bookings")
          .selectAll()
          .where("idempotency_key", "=", bookingIdempotencyKey)
          .executeTakeFirst();

        if (existingByKey) {
          if (isSameBookingRequest(existingByKey, bookingUserId, bookingSlotId, bookingIdempotencyKey)) {
            return {
              kind: "existing",
              booking: existingByKey,
              status: 200,
            };
          }

          return {
            kind: "idempotency_key_conflict",
          };
        }

        const existingByResource = await transaction
          .selectFrom("bookings")
          .selectAll()
          .where("user_id", "=", bookingUserId)
          .where("slot_id", "=", bookingSlotId)
          .executeTakeFirst();

        if (existingByResource) {
          return {
            kind: "already_booked",
          };
        }

        const user = await transaction
          .selectFrom("users")
          .select("id")
          .where("id", "=", bookingUserId)
          .executeTakeFirst();

        if (!user) {
          return {
            kind: "user_not_found",
          };
        }

        const slot = await transaction
          .selectFrom("slots")
          .select(["id", "remaining"])
          .where("id", "=", bookingSlotId)
          .executeTakeFirst();

        if (!slot) {
          return {
            kind: "slot_not_found",
          };
        }

        const updated = await transaction
          .updateTable("slots")
          .set(({ eb }) => ({
            remaining: eb("remaining", "-", 1),
          }))
          .where("id", "=", bookingSlotId)
          .where("remaining", ">", 0)
          .returning("id")
          .executeTakeFirst();

        if (!updated) {
          return {
            kind: "slot_full",
          };
        }

        const booking = await transaction
          .insertInto("bookings")
          .values({
            user_id: bookingUserId,
            slot_id: bookingSlotId,
            idempotency_key: bookingIdempotencyKey,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        return {
          kind: "created",
          booking,
          status: 201,
        };
      },
    );

    if (outcome.kind === "existing" || outcome.kind === "created") {
      return Response.json(serializeBooking(outcome.booking), {
        status: outcome.status,
      });
    }

    if (outcome.kind === "user_not_found") {
      return jsonError(404, "USER_NOT_FOUND", "User was not found");
    }

    if (outcome.kind === "slot_not_found") {
      return jsonError(404, "SLOT_NOT_FOUND", "Slot was not found");
    }

    if (outcome.kind === "idempotency_key_conflict") {
      return jsonError(
        409,
        "IDEMPOTENCY_KEY_CONFLICT",
        "Idempotency key is already used for a different booking",
      );
    }

    if (outcome.kind === "already_booked") {
      return jsonError(409, "ALREADY_BOOKED", "User already booked this slot");
    }

    if (outcome.kind === "slot_full") {
      return jsonError(409, "SLOT_FULL", "Slot is fully booked");
    }

    return jsonError(500, "INTERNAL_ERROR", "Unexpected booking error");
  } catch {
    const bookingByKey = await db
      .selectFrom("bookings")
      .selectAll()
      .where("idempotency_key", "=", bookingIdempotencyKey)
      .executeTakeFirst();

    if (bookingByKey) {
      if (isSameBookingRequest(bookingByKey, bookingUserId, bookingSlotId, bookingIdempotencyKey)) {
        return Response.json(serializeBooking(bookingByKey), { status: 200 });
      }

      return jsonError(
        409,
        "IDEMPOTENCY_KEY_CONFLICT",
        "Idempotency key is already used for a different booking",
      );
    }

    const bookingByResource = await db
      .selectFrom("bookings")
      .selectAll()
      .where("user_id", "=", bookingUserId)
      .where("slot_id", "=", bookingSlotId)
      .executeTakeFirst();

    if (bookingByResource) {
      return jsonError(409, "ALREADY_BOOKED", "User already booked this slot");
    }

    return jsonError(500, "INTERNAL_ERROR", "Unexpected booking error");
  }
}
