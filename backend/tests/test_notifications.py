"""In-app notifications: recipient scoping and read state."""

from sqlalchemy import select

from app.models.notification import Notification
from app.models.role import Role
from app.models.user import User
from app.services import notifications as notification_service


async def _user(db, name, role_name=None) -> User:
    user = User(name=name, email=f"{name.lower().replace(' ', '.')}@example.com")
    if role_name:
        role = (
            await db.execute(select(Role).where(Role.name == role_name))
        ).scalar_one_or_none()
        if role is None:
            role = Role(name=role_name)
            db.add(role)
        user.roles = [role]
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


async def _super_admin(db, name="Root Admin") -> User:
    return await _user(db, name, "Super Admin")


async def _all_rows(db) -> list[Notification]:
    return list((await db.execute(select(Notification))).scalars().all())


async def test_feed_is_scoped_to_the_recipient(db):
    admin = await _super_admin(db)
    other = await _user(db, "Other User", "Distributor")

    await notification_service.notify_super_admins(
        db, type="system", title="System notice"
    )

    assert await notification_service.unread_count(db, admin.id) == 1
    assert await notification_service.unread_count(db, other.id) == 0

    rows, total = await notification_service.list_notifications(db, other.id)
    assert rows == [] and total == 0

    rows, total = await notification_service.list_notifications(db, admin.id)
    assert total == 1 and rows[0].title == "System notice"


async def test_mark_read_and_mark_all_read(db):
    admin = await _super_admin(db)
    await _super_admin(db, "Second Admin")

    await notification_service.notify_super_admins(db, type="system", title="First")
    await notification_service.notify_super_admins(db, type="system", title="Second")

    mine, _ = await notification_service.list_notifications(db, admin.id)
    first_id = mine[0].id
    assert await notification_service.unread_count(db, admin.id) == 2

    assert await notification_service.mark_read(db, admin.id, first_id) is True
    assert await notification_service.unread_count(db, admin.id) == 1

    # Another user's row can never be acknowledged.
    other = await _user(db, "Someone Else", "Manager")
    assert await notification_service.mark_read(db, other.id, first_id) is False

    assert await notification_service.mark_all_read(db, admin.id) == 1
    assert await notification_service.unread_count(db, admin.id) == 0


async def test_no_super_admin_returns_zero(db):
    await _user(db, "Distributor Only", "Distributor")

    created = await notification_service.notify_super_admins(
        db, type="system", title="No recipient"
    )
    assert created == 0
    assert await _all_rows(db) == []
