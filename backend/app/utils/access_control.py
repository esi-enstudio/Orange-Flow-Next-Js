from sqlalchemy import select
from sqlalchemy.orm import Session
from app.models.user import User
from app.models.employee import Employee
from app.models.retailer import Retailer
from app.models.house import House

ADMIN_ROLE_NAMES = frozenset({
    "admin", "super admin", "super_admin", "manager", "house manager", "house_manager"
})

def is_admin_role(role_names: list[str]) -> bool:
    return any(r in ADMIN_ROLE_NAMES for r in role_names)

def is_admin_user(user: User) -> bool:
    return is_admin_role([r.name.lower() for r in user.roles])

SUPER_ADMIN_ROLE_NAMES = frozenset({"super admin", "super_admin"})

def is_super_admin_role(role_names: list[str]) -> bool:
    return any(r in SUPER_ADMIN_ROLE_NAMES for r in role_names)

def is_super_admin_user(user: User) -> bool:
    return is_super_admin_role([r.name.lower() for r in user.roles])

def user_has_permission(user, permission: str) -> bool:
    """Synchronous single-permission check for conditional route logic."""
    role_names = [str(getattr(role, "name", "")).lower() for role in getattr(user, "roles", []) or []]
    if is_admin_role(role_names):
        return True
    return any(
        getattr(perm, "name", None) == permission
        for role in getattr(user, "roles", []) or []
        for perm in getattr(role, "permissions", []) or []
    )


class AccessControl:
    def __init__(self, user: User, session: Session):
        self.user = user
        self.session = session
        self.role_names = [r.name.lower() for r in user.roles]

    async def get_data_filters(self, model):
        """
        Returns a list of SQLAlchemy filter conditions based on user role and profile.
        Supports models that have house_id, employee_id, or retailer_id/retailer_code.
        """
        filters = []
        
        # 1. House Manager / Admin / Super Admin (Can see everything in their assigned houses)
        if any(role in self.role_names for role in ['admin', 'super_admin', 'manager', 'house_manager']):
            house_ids = [h.id for h in self.user.houses]
            if hasattr(model, 'house_id'):
                filters.append(model.house_id.in_(house_ids))
            elif model == Employee:
                # Employee has no house_id, so we filter by their linked user's houses
                from app.models.user import user_houses
                filters.append(model.user_id.in_(
                    select(User.id).join(user_houses).where(user_houses.c.house_id.in_(house_ids))
                ))
            return filters

        # 2. Supervisor / Field Manager (identified by user role)
        emp_profile = self.user.employee_profile
        if emp_profile and any("supervisor" in r for r in self.role_names):
            sub_res = await self.session.execute(
                select(Employee.id).where(Employee.house_id == emp_profile.house_id)
            )
            rso_ids = [r[0] for r in sub_res.all()]
            
            if hasattr(model, 'employee_id'):
                filters.append(model.employee_id.in_(rso_ids))
            elif hasattr(model, 'house_id'):
                house_ids = [h.id for h in self.user.houses]
                if house_ids:
                    filters.append(model.house_id.in_(house_ids))
            elif model == Employee:
                filters.append(model.id.in_(rso_ids))
            return filters

        # 3. RSO / BP / regular employee (identified by having an employee_profile)
        if emp_profile:
            if hasattr(model, 'employee_id'):
                filters.append(model.employee_id == emp_profile.id)
            elif hasattr(model, 'retailer_code'):
                ret_res = await self.session.execute(
                    select(Retailer.retailer_code).where(Retailer.employee_id == emp_profile.id)
                )
                ret_codes = [r[0] for r in ret_res.all()]
                filters.append(model.retailer_code.in_(ret_codes))
            return filters

        # 4. Retailer
        # Assuming we might add a retailer_profile relationship to User later
        # Or identify them via their phone number/telegram_id
        # For now, let's look up if this user is a retailer
        ret_res = await self.session.execute(
            select(Retailer).where(Retailer.contact_no == self.user.phone_number)
        )
        retailer = ret_res.scalar_one_or_none()
        if retailer:
            if hasattr(model, 'retailer_id'):
                filters.append(model.retailer_id == retailer.id)
            elif hasattr(model, 'retailer_code'):
                filters.append(model.retailer_code == retailer.retailer_code)
            return filters

        # Default: If no profile/role matches, return a filter that matches nothing (Security first)
        filters.append(False) 
        return filters

    async def apply_filters(self, query, model):
        """Applies filters directly to a SQLAlchemy query object"""
        conditions = await self.get_data_filters(model)
        for cond in conditions:
            if cond is not False:
                query = query.where(cond)
            else:
                # Force empty result
                query = query.where(model.id == -1) 
        return query
